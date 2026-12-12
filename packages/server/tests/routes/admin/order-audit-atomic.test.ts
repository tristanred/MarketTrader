import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { buildApp } from '../../../src/app.js';
import { createTestDb, registerAdmin } from '../../helpers/app.js';
import { MockStockProvider } from '../../helpers/mock-provider.js';
import { schema } from '../../../src/db/index.js';
import { GameClientRegistry } from '../../../src/ws/registry.js';

const failing = new Set<string>();

vi.mock('../../../src/services/admin-audit.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/services/admin-audit.js')>();
  return {
    ...actual,
    recordAdminAction: vi.fn(async (...args: Parameters<typeof actual.recordAdminAction>) => {
      if (failing.has(args[1].action)) throw new Error('audit write failed');
      return actual.recordAdminAction(...args);
    }),
  };
});

/**
 * An admin cancel or force-execute and its audit row commit together: when the
 * audit cannot be written nothing happens, the admin is told so, and the
 * player is told nothing — so no order changes without a record of who did it.
 */
describe('admin order actions — the audit row is part of the change', () => {
  let app: FastifyInstance;
  let db: Awaited<ReturnType<typeof createTestDb>>;
  let headers: { Authorization: string };
  const toPlayer = vi.spyOn(GameClientRegistry.prototype, 'sendToPlayer');

  beforeAll(async () => {
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 150 });
    db = await createTestDb();
    app = await buildApp({
      db,
      provider,
      logger: false,
      disableBackgroundWork: true,
      disableRateLimit: true,
      limits: { disabled: true },
      leaderboardThrottleMs: 0,
      llmClient: null,
      analytics: null,
    });
    const { token } = await registerAdmin(app, `audit-admin-${Math.random().toString(36).slice(2)}`);
    headers = { Authorization: `Bearer ${token}` };
  });

  afterAll(async () => {
    await app.close();
    toPlayer.mockRestore();
  });

  beforeEach(() => {
    failing.clear();
    toPlayer.mockClear();
  });

  async function restingBuy(): Promise<{ tradeId: string; cash: () => Promise<number> }> {
    const game = await app.inject({
      method: 'POST',
      url: '/games',
      headers,
      payload: {
        name: 'audit',
        startDate: '2020-01-01T00:00:00.000Z',
        endDate: '2099-01-01T00:00:00.000Z',
        startingBalance: 10000,
        allowLimitOrders: true,
      },
    });
    const gameId = game.json<{ id: string }>().id;
    const placed = await app.inject({
      method: 'POST',
      url: `/games/${gameId}/trades`,
      headers,
      payload: { symbol: 'AAPL', direction: 'buy', quantity: 1, orderType: 'limit', limitPrice: 100 },
    });
    expect(placed.statusCode, placed.body).toBe(202);
    toPlayer.mockClear();
    const cash = async () => {
      const [row] = await db
        .select({ cash: schema.gamePlayers.cashBalance })
        .from(schema.gamePlayers)
        .where(eq(schema.gamePlayers.gameId, gameId));
      return Number(row!.cash);
    };
    return { tradeId: placed.json<{ orders: Array<{ id: string }> }>().orders[0]!.id, cash };
  }

  const statusOf = async (tradeId: string) =>
    (await db.select({ status: schema.trades.status }).from(schema.trades).where(eq(schema.trades.id, tradeId)))[0]?.status;

  it('a force-execute whose audit fails fills nothing and says so', async () => {
    const { tradeId, cash } = await restingBuy();
    const cashBefore = await cash();
    failing.add('trade.force_execute');

    const res = await app.inject({ method: 'POST', url: `/admin/trades/${tradeId}/force-execute`, headers, payload: {} });

    expect(res.statusCode, res.body).toBe(500);
    expect(res.body).not.toContain('audit write failed');
    expect(await statusOf(tradeId)).toBe('working');
    expect(await cash()).toBe(cashBefore);
    await app.orderAnnouncer.settled();
    expect(toPlayer).not.toHaveBeenCalled();
  });

  it('a cancel whose audit fails cancels nothing and says so', async () => {
    const { tradeId, cash } = await restingBuy();
    const cashBefore = await cash();
    failing.add('trade.cancel');

    const res = await app.inject({ method: 'DELETE', url: `/admin/trades/${tradeId}`, headers });

    expect(res.statusCode, res.body).toBe(500);
    expect(res.body).not.toContain('audit write failed');
    expect(await statusOf(tradeId)).toBe('working');
    expect(await cash()).toBe(cashBefore);
    await app.orderAnnouncer.settled();
    expect(toPlayer).not.toHaveBeenCalled();
  });

  it('a force-execute the player cannot cover is still refused with 409 execute_failed', async () => {
    const { tradeId, cash } = await restingBuy();
    const cashBefore = await cash();

    // The order holds 100; a fill at 1,000,000 needs cash the player does not have.
    const res = await app.inject({
      method: 'POST',
      url: `/admin/trades/${tradeId}/force-execute`,
      headers,
      payload: { price: 1_000_000 },
    });

    expect(res.statusCode, res.body).toBe(409);
    expect(res.json<{ error: string }>().error).toBe('execute_failed');
    expect(await statusOf(tradeId)).toBe('working');
    expect(await cash()).toBe(cashBefore);
  });

  it('with the audit written, both still work and are announced', async () => {
    const sent = () => toPlayer.mock.calls.map(([, , e]) => e.event);
    const a = await restingBuy();
    expect((await app.inject({ method: 'DELETE', url: `/admin/trades/${a.tradeId}`, headers })).statusCode).toBe(204);
    expect(await statusOf(a.tradeId)).toBe('cancelled');
    await app.orderAnnouncer.settled();
    expect(sent()).toEqual(['order_cancelled']);

    const b = await restingBuy();
    const res = await app.inject({ method: 'POST', url: `/admin/trades/${b.tradeId}/force-execute`, headers, payload: {} });
    expect(res.statusCode, res.body).toBe(200);
    expect(await statusOf(b.tradeId)).toBe('executed');
    await app.orderAnnouncer.settled();
    expect(sent()).toEqual(['trade_executed']);
  });
});
