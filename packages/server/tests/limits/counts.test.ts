import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { eq } from 'drizzle-orm';
import type { AdminUserLimitsResponse, LimitExceededBody, LimitKey } from '@markettrader/shared';
import { createTestAppWithDb, registerAdmin } from '../helpers/app.js';
import { registerUser } from '../helpers/users.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import { MockMarketStatusProvider } from '../helpers/mock-market-status.js';
import { FakeLlmClient } from '../helpers/fake-llm.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { UsageTracker } from '../../src/limits/usage-tracker.js';
import { LIMIT_CATALOGUE } from '../../src/limits/catalogue.js';
import { schema } from '../../src/db/index.js';

type Db = Awaited<ReturnType<typeof createTestAppWithDb>>['db'];
type User = Awaited<ReturnType<typeof registerUser>>;

const DAY = 86_400_000;
const sqliteTime = (msAgo: number) =>
  new Date(Date.now() - msAgo).toISOString().replace('T', ' ').slice(0, 19);

// Every figure here is far above what a case uses: a case binds a key only through
// a per-user override, which also bypasses probation and the privileged multiplier.
const ROOMY = {
  LIMITS_PROBATION_PERCENT: 100,
  LIMIT_GAMES_CREATED_PER_WEEK: 1_000,
  LIMIT_ACTIVE_GAMES_OWNED: 1_000,
  LIMIT_GAMES_JOINED_PER_DAY: 1_000,
  LIMIT_ACTIVE_GAMES_JOINED: 1_000,
  LIMIT_OPEN_ORDERS_PER_PLAYER: 1_000,
  LIMIT_REGISTRATIONS_PER_IP_PER_DAY: 1_000,
  LIMIT_STOCK_ANALYSES_PER_DAY: 1_000,
  LIMIT_TRADES_PER_MINUTE: 1_000,
  LIMIT_API_REQUESTS_PER_MINUTE: 100_000,
  WATCHLIST_MAX_PER_USER: 1_000,
  WATCHLIST_MAX_ITEMS: 1_000,
  ANALYSIS_MAX_GENERATIONS_PER_DAY: 1_000,
  MARKET_HOURS_MODE: 'pending',
} as const;

/**
 * The admin "Limits & usage" figure and the count enforcement refuses on must be
 * the same number. Each case puts a user in a state, reads `used`, then sets a
 * per-user override to exactly `used` and checks that the next action is refused
 * for that key — and admitted again at `used + 1`.
 */
describe('limit counts: the admin figure is the enforced count', () => {
  let app: FastifyInstance;
  let db: Db;
  let config: RuntimeConfig;
  let adminAuth: { authorization: string };
  let seq = 0;
  const fresh = (p: string) => `${p}${++seq}`;

  beforeAll(async () => {
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 100 });
    provider.setQuote('MSFT', { price: 100 });
    provider.setQuote('NVDA', { price: 100 });
    const marketStatus = new MockMarketStatusProvider();
    marketStatus.setResult({ state: 'REGULAR' });
    ({ app, db, config } = await createTestAppWithDb(provider, marketStatus, {
      limits: { disabled: false },
      runtimeConfig: RuntimeConfig.fromEnvironment(ROOMY),
      llmClient: new FakeLlmClient(),
    }));
    const a = await registerAdmin(app, 'counts-admin');
    adminAuth = { authorization: `Bearer ${a.token}` };
  });
  afterAll(() => app.close());

  async function used(userId: string, key: LimitKey): Promise<number | null> {
    const res = await app.inject({
      method: 'GET',
      url: `/admin/users/${userId}/limits`,
      headers: adminAuth,
    });
    expect(res.statusCode).toBe(200);
    return res.json<AdminUserLimitsResponse>().rows.find((r) => r.key === key)!.used;
  }

  async function override(userId: string, key: LimitKey, value: number): Promise<void> {
    const res = await app.inject({
      method: 'PUT',
      url: `/admin/users/${userId}/limits/${key}`,
      headers: adminAuth,
      payload: { value },
    });
    expect(res.statusCode).toBe(200);
  }

  /**
   * A windowed refusal waits for the oldest counted row to leave the window. Every
   * counted row in these cases is minutes old, so that is nearly the whole window.
   */
  function expectRefused(res: LightMyRequestResponse, key: LimitKey): void {
    expect(res.statusCode, res.body).toBeOneOf([409, 429]);
    const body = res.json<LimitExceededBody>();
    expect(body).toMatchObject({ code: 'LIMIT_EXCEEDED', limit: key });
    const windowMs = LIMIT_CATALOGUE[key].windowMs;
    if (windowMs === null) {
      expect(res.headers['retry-after']).toBeUndefined();
      return;
    }
    expect(Number(res.headers['retry-after'])).toBe(body.retryAfterSeconds);
    expect(body.retryAfterSeconds).toBeLessThanOrEqual(windowMs / 1000);
    expect(body.retryAfterSeconds).toBeGreaterThan(windowMs / 1000 - 600);
  }

  /** Refused at an override of exactly `n`, admitted at `n + 1`. */
  async function expectEnforcedAt(
    user: User,
    key: LimitKey,
    n: number,
    attempt: () => Promise<LightMyRequestResponse>,
  ): Promise<void> {
    await override(user.userId, key, n);
    expectRefused(await attempt(), key);
    await override(user.userId, key, n + 1);
    const admitted = await attempt();
    expect(admitted.statusCode, admitted.body).toBeLessThan(400);
  }

  const createGame = (user: User, extra: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/games',
      headers: user.headers,
      payload: {
        name: fresh('g'),
        startDate: new Date(Date.now() - 60_000).toISOString(),
        endDate: new Date(Date.now() + 30 * DAY).toISOString(),
        startingBalance: 100_000,
        allowLimitOrders: true,
        allowGTC: true,
        ...extra,
      },
    });
  const gameId = async (res: Promise<LightMyRequestResponse>) => {
    const r = await res;
    expect(r.statusCode, r.body).toBe(201);
    return r.json<{ id: string }>().id;
  };
  const join = (user: User, id: string) =>
    app.inject({ method: 'POST', url: `/games/${id}/join`, headers: user.headers });
  const restingBuy = (user: User, id: string) =>
    app.inject({
      method: 'POST',
      url: `/games/${id}/trades`,
      headers: user.headers,
      payload: {
        symbol: 'AAPL',
        direction: 'buy',
        quantity: 1,
        orderType: 'limit',
        timeInForce: 'gtc',
        limitPrice: 1,
      },
    });
  const endGame = (id: string) =>
    db.update(schema.games).set({ status: 'ended' }).where(eq(schema.games.id, id));

  it('gamesCreated: a game created before the window counts in neither', async () => {
    const u = await registerUser(app, fresh('created'));
    const old = await gameId(createGame(u));
    await db
      .update(schema.games)
      .set({ createdAt: sqliteTime(8 * DAY) })
      .where(eq(schema.games.id, old));
    await gameId(createGame(u));
    await gameId(createGame(u));

    expect(await used(u.userId, 'gamesCreated')).toBe(2);
    await expectEnforcedAt(u, 'gamesCreated', 2, () => createGame(u));
  });

  it('activeGamesOwned: ended games and games past their end date count in neither', async () => {
    const u = await registerUser(app, fresh('owned'));
    await endGame(await gameId(createGame(u)));
    // Stored status lags the clock: still 'active', but its end date has passed.
    const stale = await gameId(createGame(u));
    await db
      .update(schema.games)
      .set({ endDate: new Date(Date.now() - 1_000).toISOString() })
      .where(eq(schema.games.id, stale));
    await gameId(createGame(u));

    expect(await used(u.userId, 'activeGamesOwned')).toBe(1);
    await expectEnforcedAt(u, 'activeGamesOwned', 1, () => createGame(u));
  });

  it('gamesJoined: a seat taken before the window counts in neither', async () => {
    const host = await registerUser(app, fresh('jhost'));
    const ids = await Promise.all([1, 2, 3, 4].map(() => gameId(createGame(host))));
    const u = await registerUser(app, fresh('joined'));
    expect((await join(u, ids[0]!)).statusCode).toBe(201);
    await db
      .update(schema.gamePlayers)
      .set({ joinedAt: sqliteTime(2 * DAY) })
      .where(eq(schema.gamePlayers.userId, u.userId));
    expect((await join(u, ids[1]!)).statusCode).toBe(201);

    expect(await used(u.userId, 'gamesJoined')).toBe(1);
    await override(u.userId, 'gamesJoined', 1);
    expectRefused(await join(u, ids[2]!), 'gamesJoined');
    await override(u.userId, 'gamesJoined', 2);
    expect((await join(u, ids[2]!)).statusCode).toBe(201);
  });

  it('activeGamesJoined: seats in ended games count in neither', async () => {
    const host = await registerUser(app, fresh('ahost'));
    const ids = await Promise.all([1, 2, 3, 4].map(() => gameId(createGame(host))));
    const u = await registerUser(app, fresh('active'));
    expect((await join(u, ids[0]!)).statusCode).toBe(201);
    expect((await join(u, ids[1]!)).statusCode).toBe(201);
    await endGame(ids[0]!);

    expect(await used(u.userId, 'activeGamesJoined')).toBe(1);
    await override(u.userId, 'activeGamesJoined', 1);
    expectRefused(await join(u, ids[2]!), 'activeGamesJoined');
    await override(u.userId, 'activeGamesJoined', 2);
    expect((await join(u, ids[2]!)).statusCode).toBe(201);
  });

  it('openOrders: the fullest game the player can still trade in', async () => {
    const u = await registerUser(app, fresh('orders'));
    const a = await gameId(createGame(u));
    const b = await gameId(createGame(u));
    expect((await restingBuy(u, a)).statusCode).toBe(202);
    expect((await restingBuy(u, b)).statusCode).toBe(202);
    expect((await restingBuy(u, b)).statusCode).toBe(202);

    expect(await used(u.userId, 'openOrders')).toBe(2);
    await expectEnforcedAt(u, 'openOrders', 2, () => restingBuy(u, b));
  });

  // Open rows in an ended game are left untouched (settlement and the trigger
  // worker both skip ended games), and no order can be placed there, so they are
  // in no scope enforcement can ever refuse in.
  it('openOrders: open rows left in an ended game count in neither', async () => {
    const u = await registerUser(app, fresh('ended-orders'));
    const done = await gameId(createGame(u));
    for (let i = 0; i < 3; i += 1) expect((await restingBuy(u, done)).statusCode).toBe(202);
    await endGame(done);
    const live = await gameId(createGame(u));
    expect((await restingBuy(u, live)).statusCode).toBe(202);

    expect(await used(u.userId, 'openOrders')).toBe(1);
    await expectEnforcedAt(u, 'openOrders', 1, () => restingBuy(u, live));
  });

  it('watchlists: every list the user owns', async () => {
    const u = await registerUser(app, fresh('lists'));
    const make = () =>
      app.inject({
        method: 'POST',
        url: '/watchlists',
        headers: u.headers,
        payload: { name: fresh('list') },
      });
    expect((await make()).statusCode).toBe(201);
    expect((await make()).statusCode).toBe(201);

    expect(await used(u.userId, 'watchlists')).toBe(2);
    await expectEnforcedAt(u, 'watchlists', 2, make);
  });

  it('watchlistItems: the fullest list', async () => {
    const u = await registerUser(app, fresh('items'));
    const list = async () =>
      (
        await app.inject({
          method: 'POST',
          url: '/watchlists',
          headers: u.headers,
          payload: { name: fresh('list') },
        })
      ).json<{ id: string }>().id;
    const add = (id: string, symbol: string) =>
      app.inject({
        method: 'POST',
        url: `/watchlists/${id}/items`,
        headers: u.headers,
        payload: { symbol },
      });
    const full = await list();
    const sparse = await list();
    for (const s of ['AAPL', 'MSFT', 'NVDA']) expect((await add(full, s)).statusCode).toBe(200);
    expect((await add(sparse, 'AAPL')).statusCode).toBe(200);

    expect(await used(u.userId, 'watchlistItems')).toBe(3);
    await override(u.userId, 'watchlistItems', 3);
    expectRefused(await add(full, 'TSLA'), 'watchlistItems');
    await override(u.userId, 'watchlistItems', 4);
    expect((await add(full, 'TSLA')).statusCode).toBe(200);
  });

  it('registrationsPerIp: the target registration address, inside the window', async () => {
    const ip = '198.51.100.9';
    const first = await registerUser(app, fresh('ip'), { remoteAddress: ip });
    await db
      .update(schema.users)
      .set({ createdAt: sqliteTime(2 * DAY) })
      .where(eq(schema.users.id, first.userId));
    const target = await registerUser(app, fresh('ip'), { remoteAddress: ip });
    await registerUser(app, fresh('ip'), { remoteAddress: ip });

    const n = await used(target.userId, 'registrationsPerIp');
    expect(n).toBe(2);
    const register = () =>
      app.inject({
        method: 'POST',
        url: '/auth/register',
        payload: { username: fresh('ip'), password: 'password123' },
        remoteAddress: ip,
      });
    // Not overridable per user: it applies per address, so the global value binds it.
    config.set('LIMIT_REGISTRATIONS_PER_IP_PER_DAY', n!);
    expectRefused(await register(), 'registrationsPerIp');
    config.set('LIMIT_REGISTRATIONS_PER_IP_PER_DAY', n! + 1);
    expect((await register()).statusCode).toBe(201);
    config.set('LIMIT_REGISTRATIONS_PER_IP_PER_DAY', ROOMY.LIMIT_REGISTRATIONS_PER_IP_PER_DAY);
  });

  it('stockAnalyses: successful analyses in the window, never failures', async () => {
    const u = await registerUser(app, fresh('analyst'));
    const analyze = (symbol: string) =>
      app.inject({ method: 'POST', url: `/stocks/${symbol}/analysis`, headers: u.headers });
    expect((await analyze('AAPL')).statusCode).toBe(200);
    const base = {
      model: 'm',
      promptVersion: 1,
      priceAtAnalysis: 1,
      durationMs: 1,
      generatedBy: u.userId,
    };
    await db.insert(schema.stockAnalyses).values([
      { ...base, symbol: 'OLD', status: 'ok', createdAt: sqliteTime(2 * DAY) },
      { ...base, symbol: 'BAD', status: 'failed' },
    ]);

    expect(await used(u.userId, 'stockAnalyses')).toBe(1);
    await override(u.userId, 'stockAnalyses', 1);
    expectRefused(await analyze('MSFT'), 'stockAnalyses');
    await override(u.userId, 'stockAnalyses', 2);
    expect((await analyze('MSFT')).statusCode).toBe(200);
  });

  // The card loads for any account, so its cost must not grow with how many games
  // or lists that account has: one statement per key, whatever the data.
  it('one load of the card runs as many statements for four games and lists as for one', async () => {
    const statementsFor = async (n: number): Promise<number> => {
      const u = await registerUser(app, fresh('cost'));
      for (let i = 0; i < n; i += 1) {
        const id = await gameId(createGame(u));
        expect((await restingBuy(u, id)).statusCode).toBe(202);
        const list = await app.inject({
          method: 'POST',
          url: '/watchlists',
          headers: u.headers,
          payload: { name: fresh('cost-list') },
        });
        const listId = list.json<{ id: string }>().id;
        expect((await app.inject({
          method: 'POST',
          url: `/watchlists/${listId}/items`,
          headers: u.headers,
          payload: { symbol: 'AAPL' },
        })).statusCode).toBe(200);
      }
      const spy = vi.spyOn(db.$client, 'execute');
      try {
        expect(await used(u.userId, 'openOrders')).toBe(1);
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
      }
    };
    expect(await statementsFor(4)).toBe(await statementsFor(1));
  });

  it('rate keys counted by @fastify/rate-limit stores report no figure', async () => {
    const u = await registerUser(app, fresh('rates'));
    for (const key of ['trades', 'orderCancels', 'codeLookups', 'wsSubscribes'] as const) {
      expect(await used(u.userId, key)).toBeNull();
    }
  });

  it('wsConnections: a user with no socket open', async () => {
    const u = await registerUser(app, fresh('sockets'));
    expect(await used(u.userId, 'wsConnections')).toBe(0);
  });
});

describe('limit counts: apiRequests', () => {
  it('shows the count the next request is checked against', async () => {
    // A frozen clock, so the sliding minute cannot reweight between reading and refusing.
    const at = Date.parse('2026-06-01T12:00:30.000Z');
    const tracker = new UsageTracker({ now: () => at });
    const { app } = await createTestAppWithDb(undefined, undefined, {
      limits: { disabled: false },
      runtimeConfig: RuntimeConfig.fromEnvironment(ROOMY),
      usageTracker: tracker,
    });
    try {
      const admin = await registerAdmin(app, 'api-admin');
      const auth = { authorization: `Bearer ${admin.token}` };
      const u = await registerUser(app, 'api-user');
      const ping = () => app.inject({ method: 'GET', url: '/games', headers: u.headers });
      for (let i = 0; i < 3; i += 1) expect((await ping()).statusCode).toBe(200);

      const res = await app.inject({ method: 'GET', url: `/admin/users/${u.userId}/limits`, headers: auth });
      const n = res.json<AdminUserLimitsResponse>().rows.find((r) => r.key === 'apiRequests')!.used!;
      expect(n).toBe(3);
      await app.inject({
        method: 'PUT',
        url: `/admin/users/${u.userId}/limits/apiRequests`,
        headers: auth,
        payload: { value: n },
      });
      const refused = await ping();
      expect(refused.statusCode).toBe(429);
      expect(refused.json<LimitExceededBody>().limit).toBe('apiRequests');
    } finally {
      await app.close();
    }
  });
});
