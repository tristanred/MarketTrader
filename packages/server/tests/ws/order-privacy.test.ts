import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import WebSocket from 'ws';
import type { AddressInfo } from 'net';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { buildApp } from '../../src/app.js';
import { createTestDb, registerAdmin } from '../helpers/app.js';
import { registerUser } from '../helpers/users.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import { MockMarketStatusProvider } from '../helpers/mock-market-status.js';
import { WS_AUTH_SUBPROTOCOL } from '../../src/ws/subprotocol.js';
import { schema } from '../../src/db/index.js';
import type { Db } from '../../src/db/index.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { EventBus } from '../../src/events/bus.js';
import { GameLifecycle } from '../../src/services/game-lifecycle.js';
import { runPendingOrdersTick } from '../../src/workers/pending-orders.js';

/** Every raw frame a socket receives, in arrival order. */
class Listener {
  readonly frames: string[] = [];
  private constructor(readonly ws: WebSocket) {
    ws.on('message', (data: Buffer) => this.frames.push(data.toString()));
  }

  static async open(port: number, gameId: string, token: string): Promise<Listener> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/games/${gameId}/live`, [WS_AUTH_SUBPROTOCOL, token]);
    const listener = new Listener(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return listener;
  }

  events(): string[] {
    return this.frames.map((f) => (JSON.parse(f) as { event: string }).event);
  }

  /** Resolves once `count` frames of `event` have arrived in total. */
  async waitFor(event: string, count: number): Promise<void> {
    const deadline = Date.now() + 3_000;
    while (this.events().filter((e) => e === event).length < count) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} × ${event}: got ${this.events().join(', ')}`);
      await new Promise((r) => setImmediate(r));
    }
  }

  close(): void {
    this.ws.close();
  }
}

/**
 * Another player's orders and trades are private: across the whole life of
 * one player's orders — placed, triggered, cancelled, expired, a bracket and
 * its legs, filled, repriced or force-executed by an admin, cancelled by the
 * game's end — no frame that reaches a rival's socket, or an admin's playing in
 * the game, may mention them; only the leaderboard each change moves. Real sockets through the real app, so any route or worker that
 * reaches a socket by any path is caught.
 */
describe('order events reach only the owner', () => {
  let app: FastifyInstance;
  let db: Db;
  let port: number;
  const provider = new MockStockProvider();
  const config = RuntimeConfig.fromEnvironment();

  beforeAll(async () => {
    provider.setQuote('AAPL', { price: 150 });
    provider.setQuote('ZPRV', { price: 150 });
    const raw = await createTestDb();
    db = raw as unknown as Db;
    app = await buildApp({
      db: raw,
      provider,
      marketStatusProvider: new MockMarketStatusProvider(),
      logger: false,
      disableBackgroundWork: true,
      disableRateLimit: true,
      limits: { disabled: true },
      leaderboardThrottleMs: 0,
      runtimeConfig: config,
      llmClient: null,
      analytics: null,
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    port = (app.server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await app.close();
  });

  const tick = async () => {
    await runPendingOrdersTick({
      db,
      provider,
      marketStatusProvider: new MockMarketStatusProvider(),
      announcer: app.orderAnnouncer,
      lifecycle: new GameLifecycle({ db, bus: new EventBus(), config }),
      config,
    });
    await app.orderAnnouncer.settled();
  };

  it('no frame a rival or a playing admin receives mentions the owner’s orders', async () => {
    const tag = Math.random().toString(36).slice(2, 8);
    const owner = await registerUser(app, `priv-owner-${tag}`);
    const rival = await registerUser(app, `priv-rival-${tag}`);
    const admin = await registerAdmin(app, `priv-admin-${tag}`);
    const adminHeaders = { authorization: `Bearer ${admin.token}` };
    const created = await app.inject({
      method: 'POST',
      url: '/games',
      headers: owner.headers,
      payload: {
        name: `privacy-${tag}`,
        startDate: '2020-01-01T00:00:00.000Z',
        endDate: '2099-01-01T00:00:00.000Z',
        startingBalance: 100_000,
        visibility: 'public',
        allowLimitOrders: true,
        allowStopOrders: true,
        allowBracketOrders: true,
        allowGTC: true,
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const gameId = created.json<{ id: string }>().id;
    let rivalGamePlayerId = '';
    for (const headers of [rival.headers, adminHeaders]) {
      const joined = await app.inject({ method: 'POST', url: `/games/${gameId}/join`, headers, payload: {} });
      expect(joined.statusCode, joined.body).toBe(201);
      if (headers === rival.headers) rivalGamePlayerId = joined.json<{ playerId: string }>().playerId;
    }

    const ownerSocket = await Listener.open(port, gameId, owner.token);
    const rivalSocket = await Listener.open(port, gameId, rival.token);
    const adminSocket = await Listener.open(port, gameId, admin.token);
    const watchers = [rivalSocket, adminSocket];

    // A public fill by the rival: every admitted socket hears its leaderboard.
    let boards = 0;
    const publicFill = async () => {
      const res = await app.inject({
        method: 'POST', url: `/games/${gameId}/trades`, headers: rival.headers,
        payload: { symbol: 'AAPL', direction: 'buy', quantity: 1 },
      });
      expect(res.statusCode, res.body).toBe(201);
      await app.orderAnnouncer.settled();
      boards += 1;
      for (const s of [ownerSocket, ...watchers]) await s.waitFor('leaderboard_update', boards);
    };
    await publicFill();
    const before = watchers.map((s) => s.frames.length);

    const place = async (payload: Record<string, unknown>) => {
      const res = await app.inject({ method: 'POST', url: `/games/${gameId}/trades`, headers: owner.headers, payload });
      expect(res.statusCode, res.body).toBe(202);
      return res.json<{ orders: Array<{ id: string; bracketRole: string | null }> }>().orders;
    };
    const cancel = async (tradeId: string) => {
      const res = await app.inject({ method: 'DELETE', url: `/games/${gameId}/trades/${tradeId}`, headers: owner.headers });
      expect(res.statusCode, res.body).toBe(204);
      await app.orderAnnouncer.settled();
    };

    // Placed, then cancelled by the owner.
    const [limit] = await place({
      symbol: 'ZPRV', direction: 'buy', quantity: 3, orderType: 'limit', timeInForce: 'gtc', limitPrice: 123.45,
    });
    await cancel(limit!.id);

    // A stop-limit whose stop crosses (triggered), then cancelled.
    const [stopLimit] = await place({
      symbol: 'ZPRV', direction: 'buy', quantity: 2, orderType: 'stop_limit', timeInForce: 'gtc',
      stopPrice: 160.55, limitPrice: 158.65,
    });
    provider.setQuote('ZPRV', { price: 161 });
    await tick();
    provider.setQuote('ZPRV', { price: 150 });
    await cancel(stopLimit!.id);

    // A bracket, cancelled at its entry: its legs go with it.
    const bracket = await place({
      symbol: 'ZPRV', direction: 'buy', quantity: 4, orderType: 'bracket', timeInForce: 'gtc',
      limitPrice: 124.56, takeProfitPrice: 189.01, stopLossPrice: 99.87,
    });
    await cancel(bracket.find((o) => o.bracketRole === 'entry')!.id);

    // A day order that expires.
    const [day] = await place({
      symbol: 'ZPRV', direction: 'buy', quantity: 1, orderType: 'limit', timeInForce: 'day', limitPrice: 111.11,
    });
    await db.update(schema.trades).set({ expiresAt: '2020-01-01T00:00:00.000Z' }).where(eq(schema.trades.id, day!.id));
    await tick();

    // Fills, which are private too: the owner's market buy, and a resting
    // limit the tick fills. Everyone hears only the leaderboard they move.
    const market = await app.inject({
      method: 'POST', url: `/games/${gameId}/trades`, headers: owner.headers,
      payload: { symbol: 'ZPRV', direction: 'buy', quantity: 1 },
    });
    expect(market.statusCode, market.body).toBe(201);
    await app.orderAnnouncer.settled();
    boards += 1;
    const [fillable] = await place({
      symbol: 'ZPRV', direction: 'buy', quantity: 1, orderType: 'limit', timeInForce: 'gtc', limitPrice: 155.55,
    });
    await tick();
    boards += 1;

    // Admin changes to the owner's account, which reach the owner as
    // portfolio_changed or order events and everyone else as a board.
    const repriced = await app.inject({
      method: 'PATCH', url: `/admin/trades/${market.json<{ trade: { id: string } }>().trade.id}/price`,
      headers: adminHeaders, payload: { price: 147.89 },
    });
    expect(repriced.statusCode, repriced.body).toBe(204);
    await app.orderAnnouncer.settled();
    boards += 1;

    // A bracket whose entry fills, then an admin force-executes its take-profit:
    // the fill and the stop-loss it cancels are the owner's alone.
    const armed = await place({
      symbol: 'ZPRV', direction: 'buy', quantity: 1, orderType: 'bracket', timeInForce: 'gtc',
      limitPrice: 156.78, takeProfitPrice: 191.23, stopLossPrice: 98.76,
    });
    await tick();
    boards += 1;
    const forced = await app.inject({
      method: 'POST', url: `/admin/trades/${armed.find((o) => o.bracketRole === 'take_profit')!.id}/force-execute`,
      headers: adminHeaders, payload: { price: 193.21 },
    });
    expect(forced.statusCode, forced.body).toBe(200);
    await app.orderAnnouncer.settled();
    boards += 1;

    // The game ends with an order still open; its cancel is the owner's alone.
    const [leftOpen] = await place({
      symbol: 'ZPRV', direction: 'buy', quantity: 1, orderType: 'limit', timeInForce: 'gtc', limitPrice: 112.34,
    });
    const ended = await app.inject({
      method: 'POST', url: `/admin/games/${gameId}/status`, headers: adminHeaders, payload: { status: 'ended' },
    });
    expect(ended.statusCode, ended.body).toBe(204);
    await app.orderAnnouncer.settled();

    // Frames on one socket arrive in order: once this board is in, every
    // earlier frame meant for the watchers is too. The game has ended, so the
    // last board comes from an admin cash edit on the rival.
    const sentinel = await app.inject({
      method: 'PATCH', url: `/admin/players/${rivalGamePlayerId}/cash`, headers: adminHeaders, payload: { cashBalance: 50_000 },
    });
    expect(sentinel.statusCode, sentinel.body).toBe(204);
    await app.orderAnnouncer.settled();
    boards += 1;
    for (const sock of [ownerSocket, ...watchers]) await sock.waitFor('leaderboard_update', boards);

    const orderIds = [
      limit!.id, stopLimit!.id, ...bracket.map((o) => o.id), day!.id, fillable!.id, ...armed.map((o) => o.id), leftOpen!.id,
    ];
    const prices = [
      '123.45', '160.55', '158.65', '124.56', '189.01', '99.87', '111.11', '155.55',
      '147.89', '156.78', '191.23', '98.76', '193.21', '112.34',
    ];
    const secrets = [...orderIds, owner.userId, 'ZPRV', ...prices];
    const watcherIds = [rival.userId, admin.userId];
    for (const [i, s] of watchers.entries()) {
      const seen = s.frames.slice(before[i]);
      expect(seen.length).toBeGreaterThan(0);
      for (const frame of seen) {
        const parsed = JSON.parse(frame) as { event: string; data?: { playerId?: string } };
        // A watcher may hear the board, achievements (public by design), and
        // events about its own account — nothing else.
        const own = parsed.data?.playerId === watcherIds[i];
        expect(
          ['leaderboard_update', 'achievement_unlocked'].includes(parsed.event) || own,
          `a watcher received ${frame}`,
        ).toBe(true);
        // The board names every player, the owner included; it carries no orders.
        const checked = parsed.event === 'leaderboard_update' ? secrets.filter((x) => x !== owner.userId) : secrets;
        for (const secret of checked) expect(frame, `a watcher received ${frame}`).not.toContain(secret);
      }
    }

    // Not vacuous: the owner heard every one of them.
    const count = (event: string) => ownerSocket.events().filter((e) => e === event).length;
    expect(count('order_placed')).toBe(11);
    expect(count('order_triggered')).toBe(1);
    expect(count('order_cancelled')).toBe(8);
    expect(count('trade_executed')).toBe(4);
    expect(count('portfolio_changed')).toBe(1);
    // And the watchers did hear every board.
    for (const w of watchers) expect(w.events().filter((e) => e === 'leaderboard_update')).toHaveLength(boards);

    for (const s of [ownerSocket, ...watchers]) s.close();
  });
});
