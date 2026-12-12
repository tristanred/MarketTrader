import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq, inArray } from 'drizzle-orm';
import { metrics as metricsApi } from '@opentelemetry/api';
import { metrics as metricsSdk } from '@opentelemetry/sdk-node';
import type { WsServerEvent } from '@markettrader/shared';
import { createTestAppWithDb, createTestDb, registerAdmin } from '../helpers/app.js';
import { buildApp } from '../../src/app.js';
import { registerUser } from '../helpers/users.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import { MockMarketStatusProvider } from '../helpers/mock-market-status.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { GameClientRegistry } from '../../src/ws/registry.js';
import { EventBus } from '../../src/events/bus.js';
import type { DomainEvent } from '../../src/events/types.js';
import { schema } from '../../src/db/index.js';
import type { Db } from '../../src/db/index.js';
import { runPendingOrdersTick } from '../../src/workers/pending-orders.js';
import { OrderAnnouncer } from '../../src/services/order-announcer.js';
import { GameLifecycle } from '../../src/services/game-lifecycle.js';
import { meters } from '../../src/observability/telemetry.js';

/**
 * What every order transition announces, caller by caller: the socket event to
 * the game, the domain events on the bus, the leaderboard refresh (snapshot +
 * `leaderboard_update`) and the settlement metric. Broadcasts and emits are
 * observed on the prototypes, so the route, the worker and the admin handlers
 * are all seen through the one spy whatever instance they hold.
 */
describe('order outcomes — what each transition announces', () => {
  let app: FastifyInstance;
  let db: Db;
  let config: RuntimeConfig;
  let adminHeaders: { authorization: string };
  const provider = new MockStockProvider();
  const marketStatus = new MockMarketStatusProvider();
  const openMarket = new MockMarketStatusProvider();
  let meterProvider: metricsSdk.MeterProvider;

  const broadcast = vi.spyOn(GameClientRegistry.prototype, 'broadcast');
  const toPlayer = vi.spyOn(GameClientRegistry.prototype, 'sendToPlayer');
  const clearSockets = () => {
    broadcast.mockClear();
    toPlayer.mockClear();
  };
  const emit = vi.spyOn(EventBus.prototype, 'emit');
  let settled: { mock: { calls: unknown[][] }; mockClear: () => void };

  beforeAll(async () => {
    // A real provider before the first instrument is built, so the settlement
    // counter is its own object rather than the shared no-op one.
    meterProvider = new metricsSdk.MeterProvider();
    metricsApi.setGlobalMeterProvider(meterProvider);
    settled = vi.spyOn(meters.pendingOrdersSettled, 'add');

    config = RuntimeConfig.fromEnvironment({ MARKET_HOURS_MODE: 'pending' });
    const built = await createTestAppWithDb(provider, marketStatus, { runtimeConfig: config });
    app = built.app;
    db = built.db as unknown as Db;
    adminHeaders = { authorization: `Bearer ${(await registerAdmin(app, `oo-admin-${rand()}`)).token}` };
  });

  afterAll(async () => {
    await app.close();
    await meterProvider.shutdown();
    metricsApi.disable();
  });

  beforeEach(() => {
    provider.setQuote('AAPL', { price: 150 });
    marketStatus.setResult({ state: 'REGULAR' });
    clearSockets();
    emit.mockClear();
    settled.mockClear();
  });

  function rand(): string {
    return Math.random().toString(36).slice(2, 10);
  }

  async function seedGame(): Promise<{ gameId: string; headers: { authorization: string }; userId: string }> {
    const player = await registerUser(app, `oo-${rand()}`);
    const res = await app.inject({
      method: 'POST',
      url: '/games',
      headers: player.headers,
      payload: {
        name: 'oo',
        startDate: '2020-01-01T00:00:00.000Z',
        endDate: '2099-01-01T00:00:00.000Z',
        startingBalance: 10000,
        allowLimitOrders: true,
        allowStopOrders: true,
        allowBracketOrders: true,
        allowGTC: true,
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    return { gameId: res.json<{ id: string }>().id, headers: player.headers, userId: player.userId };
  }

  // Achievement unlocks also ride the game socket; they are not order outcomes.
  const ORDER_SOCKET_EVENTS = new Set([
    'order_placed', 'order_cancelled', 'order_triggered', 'trade_executed', 'portfolio_changed', 'leaderboard_update',
  ]);
  const ORDER_BUS_EVENTS = new Set(['trade.executed', 'holdings.changed', 'position.closed', 'snapshot.recorded']);

  /** Every event sent in the game, whole-game or to one player, in the order sent. */
  function socketEvents(gameId: string): WsServerEvent[] {
    const sent = [
      ...broadcast.mock.calls.map(([g, e], i) => ({ g, e, at: broadcast.mock.invocationCallOrder[i]! })),
      ...toPlayer.mock.calls.map(([g, , e], i) => ({ g, e, at: toPlayer.mock.invocationCallOrder[i]! })),
    ];
    return sent
      .sort((a, b) => a.at - b.at)
      .filter(({ g, e }) => g === gameId && ORDER_SOCKET_EVENTS.has(e.event))
      .map(({ e }) => e);
  }
  function socketNames(gameId: string): string[] {
    return socketEvents(gameId).map((e) => e.event);
  }
  function busNames(gameId: string): string[] {
    return emit.mock.calls
      .map(([e]) => e as DomainEvent)
      .filter((e) => 'gameId' in e && e.gameId === gameId && ORDER_BUS_EVENTS.has(e.type))
      .map((e) => e.type);
  }
  function settledOutcomes(): string[] {
    return settled.mock.calls.map((c: unknown[]) => String((c[1] as { outcome: string }).outcome));
  }
  /** Waits for the app announcer's follow-on work, so an assertion that something did not happen means it. */
  const quiet = () => app.orderAnnouncer.settled();

  const tick = async () => {
    const announcer = new OrderAnnouncer({
      db, provider, registry: new GameClientRegistry(), bus: new EventBus(), leaderboardThrottleMs: 0,
    });
    await runPendingOrdersTick({
      db,
      provider,
      marketStatusProvider: openMarket,
      announcer,
      lifecycle: new GameLifecycle({ db, bus: new EventBus(), config }),
      config,
    });
    await announcer.settled();
  };

  async function place(gameId: string, headers: { authorization: string }, payload: Record<string, unknown>) {
    return app.inject({ method: 'POST', url: `/games/${gameId}/trades`, headers, payload });
  }

  async function placeRestingLimit(gameId: string, headers: { authorization: string }): Promise<string> {
    const res = await place(gameId, headers, {
      symbol: 'AAPL', direction: 'buy', quantity: 1, orderType: 'limit', limitPrice: 100, timeInForce: 'gtc',
    });
    expect(res.statusCode, res.body).toBe(202);
    return res.json<{ orders: Array<{ id: string }> }>().orders[0]!.id;
  }

  async function placePending(gameId: string, headers: { authorization: string }, quantity = 1): Promise<string> {
    marketStatus.setResult({ state: 'CLOSED' });
    const res = await place(gameId, headers, { symbol: 'AAPL', direction: 'buy', quantity });
    marketStatus.setResult({ state: 'REGULAR' });
    expect(res.statusCode, res.body).toBe(202);
    return res.json<{ pending: { id: string } }>().pending.id;
  }

  describe('placed', () => {
    it('a working order sends order_placed to its owner and refreshes nothing', async () => {
      const { gameId, headers, userId } = await seedGame();
      await placeRestingLimit(gameId, headers);
      await quiet();
      expect(socketNames(gameId)).toEqual(['order_placed']);
      expect(busNames(gameId)).toEqual([]);
      expect(toPlayer.mock.calls.map(([g, to]) => [g, to])).toEqual([[gameId, userId]]);
      expect(socketEvents(gameId)[0]).toMatchObject({ data: { order: { limitPrice: 100, reservedCash: 100 } } });
    });

    it('a queued order sends order_placed to its owner and refreshes nothing', async () => {
      const { gameId, headers, userId } = await seedGame();
      const pendingId = await placePending(gameId, headers);
      await quiet();
      expect(socketNames(gameId)).toEqual(['order_placed']);
      expect(busNames(gameId)).toEqual([]);
      expect(toPlayer.mock.calls.map(([g, to]) => [g, to])).toEqual([[gameId, userId]]);
      expect(socketEvents(gameId)[0]).toMatchObject({ data: { playerId: userId, order: { id: pendingId, reservedPrice: 150 } } });
    });
  });

  describe('filled', () => {
    it('a market order fills with trade_executed, bus events, a snapshot and leaderboard_update', async () => {
      const { gameId, headers } = await seedGame();
      const res = await place(gameId, headers, { symbol: 'AAPL', direction: 'buy', quantity: 1 });
      expect(res.statusCode).toBe(201);
      await quiet();
      expect(socketNames(gameId)).toEqual(['trade_executed', 'leaderboard_update']);
      expect(busNames(gameId)).toEqual(
        expect.arrayContaining(['trade.executed', 'holdings.changed', 'snapshot.recorded']),
      );
    });

    it('a trigger fill does the same, and meters filled', async () => {
      const { gameId, headers } = await seedGame();
      await placeRestingLimit(gameId, headers);
      clearSockets();
      provider.setQuote('AAPL', { price: 90 });
      await tick();
      expect(socketNames(gameId)).toEqual(['trade_executed', 'leaderboard_update']);
      expect(busNames(gameId)).toEqual(
        expect.arrayContaining(['trade.executed', 'holdings.changed', 'snapshot.recorded']),
      );
      expect(settledOutcomes()).toContain('filled');
    });

    it('a settle fill does the same, and meters filled', async () => {
      const { gameId, headers } = await seedGame();
      await placePending(gameId, headers);
      clearSockets();
      await tick();
      expect(socketNames(gameId)).toEqual(['trade_executed', 'leaderboard_update']);
      expect(busNames(gameId)).toEqual(
        expect.arrayContaining(['trade.executed', 'holdings.changed', 'snapshot.recorded']),
      );
      expect(settledOutcomes()).toContain('filled');
    });

    it('an admin force-execute does the same', async () => {
      const { gameId, headers } = await seedGame();
      const tradeId = await placeRestingLimit(gameId, headers);
      clearSockets();
      const res = await app.inject({
        method: 'POST', url: `/admin/trades/${tradeId}/force-execute`, headers: adminHeaders, payload: {},
      });
      expect(res.statusCode, res.body).toBe(200);
      await quiet();
      expect(socketNames(gameId)).toEqual(['trade_executed', 'leaderboard_update']);
      expect(busNames(gameId)).toEqual(
        expect.arrayContaining(['trade.executed', 'holdings.changed', 'snapshot.recorded']),
      );
      // What the achievement engine keys on: it treats every origin alike.
      expect(emit.mock.calls.map(([e]) => e)).toContainEqual(
        expect.objectContaining({ type: 'trade.executed', tradeId, origin: 'admin' }),
      );
    });
  });

  describe('cancelled', () => {
    it('a player cancelling a working order sends order_cancelled', async () => {
      const { gameId, headers } = await seedGame();
      const tradeId = await placeRestingLimit(gameId, headers);
      clearSockets();
      const res = await app.inject({ method: 'DELETE', url: `/games/${gameId}/trades/${tradeId}`, headers });
      expect(res.statusCode).toBe(204);
      expect(socketEvents(gameId)).toEqual([
        { event: 'order_cancelled', data: expect.objectContaining({ tradeId, reason: 'USER_CANCELLED' }) },
      ]);
    });

    it('a player cancelling a pending order sends order_cancelled', async () => {
      const { gameId, headers } = await seedGame();
      const pendingId = await placePending(gameId, headers);
      clearSockets();
      const res = await app.inject({ method: 'DELETE', url: `/games/${gameId}/trades/pending/${pendingId}`, headers });
      expect(res.statusCode).toBe(204);
      expect(socketEvents(gameId)).toEqual([
        { event: 'order_cancelled', data: expect.objectContaining({ tradeId: pendingId, reason: 'USER_CANCELLED' }) },
      ]);
    });

    it('an admin cancel sends order_cancelled, working or pending', async () => {
      const { gameId, headers } = await seedGame();
      const workingId = await placeRestingLimit(gameId, headers);
      const pendingId = await placePending(gameId, headers);
      clearSockets();
      for (const id of [workingId, pendingId]) {
        const res = await app.inject({ method: 'DELETE', url: `/admin/trades/${id}`, headers: adminHeaders });
        expect(res.statusCode).toBe(204);
      }
      expect(socketEvents(gameId)).toEqual([workingId, pendingId].map((tradeId) => ({
        event: 'order_cancelled', data: expect.objectContaining({ tradeId, reason: 'admin_cancel' }),
      })));
    });

    it('an admin bulk cancel sends order_cancelled for each order', async () => {
      const { gameId, headers } = await seedGame();
      const workingId = await placeRestingLimit(gameId, headers);
      const pendingId = await placePending(gameId, headers);
      clearSockets();
      const res = await app.inject({
        method: 'POST', url: `/admin/games/${gameId}/cancel-working-orders`, headers: adminHeaders,
      });
      expect(res.json<{ cancelled: number }>().cancelled).toBe(2);
      expect(socketEvents(gameId)).toEqual(expect.arrayContaining([workingId, pendingId].map((tradeId) => ({
        event: 'order_cancelled', data: expect.objectContaining({ tradeId, reason: 'admin_bulk_cancel' }),
      }))));
      expect(socketEvents(gameId)).toHaveLength(2);
    });

    it('an admin bulk cancel carries on past an order it cannot cancel and says how many failed', async () => {
      const { gameId, headers } = await seedGame();
      const pendingId = await placePending(gameId, headers);
      const [gp] = await db
        .select({ id: schema.trades.gamePlayerId })
        .from(schema.trades)
        .where(eq(schema.trades.id, pendingId));
      // A sell whose shares were never reserved on the holding: its release throws.
      await db.insert(schema.portfolios).values({ gamePlayerId: gp!.id, symbol: 'BRKN', quantity: 5, avgCostBasis: 10 });
      const [broken] = await db
        .insert(schema.trades)
        .values({
          gamePlayerId: gp!.id, symbol: 'BRKN', direction: 'sell', quantity: 5, status: 'working',
          orderType: 'limit', timeInForce: 'gtc', limitPrice: 99,
        })
        .returning({ id: schema.trades.id });
      clearSockets();
      const res = await app.inject({
        method: 'POST', url: `/admin/games/${gameId}/cancel-working-orders`, headers: adminHeaders,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ cancelled: 1, failed: 1 });
      expect(socketEvents(gameId)).toEqual([
        { event: 'order_cancelled', data: expect.objectContaining({ tradeId: pendingId, reason: 'admin_bulk_cancel' }) },
      ]);
      const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, broken!.id));
      expect(row?.status).toBe('working');
      // Leave the game clean for the shared database's invariant checks.
      await db.delete(schema.trades).where(eq(schema.trades.id, broken!.id));
    });

    it('a day order that expires sends order_cancelled TIF_EXPIRED, meters expired, and leaves the board alone', async () => {
      const { gameId, headers } = await seedGame();
      const tradeId = await placeRestingLimit(gameId, headers);
      await db.update(schema.trades).set({ expiresAt: '2020-01-01T00:00:00.000Z' }).where(eq(schema.trades.id, tradeId));
      clearSockets();
      await tick();
      expect(socketEvents(gameId)).toEqual([
        { event: 'order_cancelled', data: expect.objectContaining({ tradeId, reason: 'TIF_EXPIRED' }) },
      ]);
      expect(settledOutcomes()).toContain('expired');
    });

    it('an expired bracket announces each order with the reason stored on its row', async () => {
      const { gameId, headers } = await seedGame();
      const res = await place(gameId, headers, {
        symbol: 'AAPL', direction: 'buy', quantity: 1, orderType: 'bracket', timeInForce: 'day',
        limitPrice: 100, takeProfitPrice: 120, stopLossPrice: 90,
      });
      expect(res.statusCode, res.body).toBe(202);
      const ids = res.json<{ orders: Array<{ id: string }> }>().orders.map((o) => o.id);
      await db.update(schema.trades).set({ expiresAt: '2020-01-01T00:00:00.000Z' }).where(inArray(schema.trades.id, ids));
      provider.setQuote('AAPL', { price: 150 });
      clearSockets();
      await tick();
      const stored = await db
        .select({ tradeId: schema.trades.id, reason: schema.trades.cancelReason })
        .from(schema.trades)
        .where(inArray(schema.trades.id, ids));
      expect(new Set(stored.map((r) => r.reason))).toEqual(new Set(['TIF_EXPIRED', 'PARENT_CANCELLED']));
      const sent = socketEvents(gameId).map((e) => (e.event === 'order_cancelled' ? e.data : null));
      expect(sent).toHaveLength(3);
      expect(sent).toEqual(
        expect.arrayContaining(stored.map((r) => expect.objectContaining({ tradeId: r.tradeId, reason: r.reason }))),
      );
    });

    it('ending a game announces each order it cancelled as GAME_ENDED', async () => {
      const { gameId, headers } = await seedGame();
      const tradeId = await placeRestingLimit(gameId, headers);
      clearSockets();
      const res = await app.inject({
        method: 'POST', url: `/admin/games/${gameId}/status`, headers: adminHeaders, payload: { status: 'ended' },
      });
      expect(res.statusCode, res.body).toBe(204);
      const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, tradeId));
      expect(row?.cancelReason).toBe('GAME_ENDED');
      expect(socketEvents(gameId)).toEqual([
        { event: 'order_cancelled', data: expect.objectContaining({ tradeId, reason: 'GAME_ENDED' }) },
      ]);
    });

    it('an order the finale missed is announced when the tick cancels it', async () => {
      const { gameId, headers } = await seedGame();
      const tradeId = await placeRestingLimit(gameId, headers);
      // Ended without its finale, as after a crash between the write and the cancel.
      await db.update(schema.games).set({ status: 'ended' }).where(eq(schema.games.id, gameId));
      clearSockets();
      await tick();
      expect(socketEvents(gameId)).toEqual([
        { event: 'order_cancelled', data: expect.objectContaining({ tradeId, reason: 'GAME_ENDED' }) },
      ]);
    });

    it('a pending order cancelled at settle sends order_cancelled and meters cancelled', async () => {
      const { gameId, headers } = await seedGame();
      const pendingId = await placePending(gameId, headers, 60);
      clearSockets();
      provider.setQuote('AAPL', { price: 200 });
      await tick();
      const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, pendingId));
      expect(row?.cancelReason).toBe('INSUFFICIENT_FUNDS_AT_SETTLE');
      expect(socketEvents(gameId)).toEqual([
        { event: 'order_cancelled', data: expect.objectContaining({ tradeId: pendingId, reason: 'INSUFFICIENT_FUNDS_AT_SETTLE' }) },
      ]);
      expect(settledOutcomes()).toContain('cancelled');
    });

    it('a bracket whose entry cannot fill announces the entry and its children', async () => {
      const { gameId, headers } = await seedGame();
      const res = await place(gameId, headers, {
        symbol: 'AAPL', direction: 'buy', quantity: 60, orderType: 'bracket',
        takeProfitPrice: 300, stopLossPrice: 100, timeInForce: 'gtc',
      });
      expect(res.statusCode, res.body).toBe(202);
      const orders = res.json<{ orders: Array<{ id: string; bracketRole: string }> }>().orders;
      const entry = orders.find((o) => o.bracketRole === 'entry')!;
      clearSockets();
      provider.setQuote('AAPL', { price: 200 });
      await tick();
      const cancelled = socketEvents(gameId).flatMap((e) => (e.event === 'order_cancelled' ? [e.data] : []));
      expect(cancelled).toEqual(orders.map((o) => expect.objectContaining({
        tradeId: o.id,
        reason: o.id === entry.id ? 'INSUFFICIENT_FUNDS_AT_FILL' : 'PARENT_CANCELLED',
      })));
      const rows = await db.select().from(schema.trades);
      expect(rows.filter((r) => orders.some((o) => o.id === r.id)).map((r) => r.status)).toEqual([
        'cancelled', 'cancelled', 'cancelled',
      ]);
    });

    it('an OCO sibling cancelled by its fill sends order_cancelled OCO_SIBLING_FILLED', async () => {
      const { gameId, headers } = await seedGame();
      const res = await place(gameId, headers, {
        symbol: 'AAPL', direction: 'buy', quantity: 1, orderType: 'bracket',
        takeProfitPrice: 300, stopLossPrice: 100, timeInForce: 'gtc',
      });
      const orders = res.json<{ orders: Array<{ id: string; bracketRole: string }> }>().orders;
      await tick();
      clearSockets();
      provider.setQuote('AAPL', { price: 310 });
      await tick();
      const sl = orders.find((o) => o.bracketRole === 'stop_loss')!;
      expect(socketEvents(gameId)).toEqual(
        expect.arrayContaining([
          { event: 'order_cancelled', data: expect.objectContaining({ tradeId: sl.id, reason: 'OCO_SIBLING_FILLED' }) },
        ]),
      );
    });
    it('an admin force-executing a bracket leg announces the sibling it cancelled', async () => {
      const { gameId, headers } = await seedGame();
      const res = await place(gameId, headers, {
        symbol: 'AAPL', direction: 'buy', quantity: 1, orderType: 'bracket',
        takeProfitPrice: 300, stopLossPrice: 100, timeInForce: 'gtc',
      });
      const orders = res.json<{ orders: Array<{ id: string; bracketRole: string }> }>().orders;
      await tick();
      const tp = orders.find((o) => o.bracketRole === 'take_profit')!;
      const sl = orders.find((o) => o.bracketRole === 'stop_loss')!;
      clearSockets();
      const forced = await app.inject({
        method: 'POST', url: `/admin/trades/${tp.id}/force-execute`, headers: adminHeaders, payload: { price: 310 },
      });
      expect(forced.statusCode, forced.body).toBe(200);
      await quiet();
      expect(socketEvents(gameId)).toEqual([
        { event: 'trade_executed', data: expect.objectContaining({ symbol: 'AAPL', direction: 'sell' }) },
        { event: 'order_cancelled', data: expect.objectContaining({ tradeId: sl.id, reason: 'OCO_SIBLING_FILLED' }) },
        { event: 'leaderboard_update', data: expect.any(Array) },
      ]);
    });
  });

  describe('triggered', () => {
    it('a stop_limit crossing its stop sends order_triggered, meters triggered, and leaves the board alone', async () => {
      const { gameId, headers } = await seedGame();
      const res = await place(gameId, headers, {
        symbol: 'AAPL', direction: 'buy', quantity: 1, orderType: 'stop_limit',
        stopPrice: 160, limitPrice: 150, timeInForce: 'gtc',
      });
      expect(res.statusCode, res.body).toBe(202);
      clearSockets();
      provider.setQuote('AAPL', { price: 165 });
      await tick();
      expect(socketNames(gameId)).toEqual(['order_triggered']);
      expect(settledOutcomes()).toContain('triggered');
    });
  });

  // An admin change to a player's account reaches the player as portfolio_changed
  // (their own sockets only) and everyone as the leaderboard it moves.
  describe('admin adjustments', () => {
    async function withFill() {
      const seeded = await seedGame();
      const res = await place(seeded.gameId, seeded.headers, { symbol: 'AAPL', direction: 'buy', quantity: 2 });
      expect(res.statusCode, res.body).toBe(201);
      const tradeId = res.json<{ trade: { id: string } }>().trade.id;
      const [gp] = await db
        .select({ id: schema.gamePlayers.id })
        .from(schema.gamePlayers)
        .where(eq(schema.gamePlayers.gameId, seeded.gameId));
      await quiet();
      clearSockets();
      return { ...seeded, tradeId, gamePlayerId: gp!.id };
    }

    function expectAdjusted(gameId: string, userId: string) {
      expect(socketNames(gameId)).toEqual(['portfolio_changed', 'leaderboard_update']);
      expect(socketEvents(gameId)[0]).toEqual({ event: 'portfolio_changed', data: { playerId: userId } });
      expect(toPlayer.mock.calls.filter(([g]) => g === gameId).map(([, to]) => to)).toEqual([userId]);
    }

    it('reversing a trade', async () => {
      const { gameId, userId, tradeId } = await withFill();
      const res = await app.inject({ method: 'POST', url: `/admin/trades/${tradeId}/reverse`, headers: adminHeaders });
      expect(res.statusCode, res.body).toBe(204);
      await quiet();
      expectAdjusted(gameId, userId);
    });

    it('editing a fill price', async () => {
      const { gameId, userId, tradeId } = await withFill();
      const res = await app.inject({
        method: 'PATCH', url: `/admin/trades/${tradeId}/price`, headers: adminHeaders, payload: { price: 140 },
      });
      expect(res.statusCode, res.body).toBe(204);
      await quiet();
      expectAdjusted(gameId, userId);
    });

    it('setting cash, adjusting holdings and wiping holdings', async () => {
      const { gameId, userId, gamePlayerId } = await withFill();
      const requests = [
        { method: 'PATCH' as const, url: `/admin/players/${gamePlayerId}/cash`, payload: { cashBalance: 5000 }, status: 204 },
        { method: 'POST' as const, url: `/admin/players/${gamePlayerId}/holdings`, payload: { symbol: 'AAPL', quantityDelta: 1 }, status: 204 },
        { method: 'DELETE' as const, url: `/admin/players/${gamePlayerId}/holdings`, payload: undefined, status: 200 },
      ];
      for (const r of requests) {
        clearSockets();
        const res = await app.inject({ method: r.method, url: r.url, headers: adminHeaders, ...(r.payload && { payload: r.payload }) });
        expect(res.statusCode, `${r.method} ${r.url}: ${res.body}`).toBe(r.status);
        await quiet();
        expectAdjusted(gameId, userId);
      }
    });

    it('resetting the game tells every player', async () => {
      const { gameId, userId } = await withFill();
      const rival = await registerUser(app, `oo-rival-${rand()}`);
      const joined = await app.inject({ method: 'POST', url: `/games/${gameId}/join`, headers: rival.headers, payload: {} });
      expect(joined.statusCode, joined.body).toBe(201);
      clearSockets();
      const res = await app.inject({ method: 'POST', url: `/admin/games/${gameId}/reset?force=true`, headers: adminHeaders });
      expect(res.statusCode, res.body).toBe(204);
      await quiet();
      expect(socketNames(gameId)).toEqual(['portfolio_changed', 'portfolio_changed', 'leaderboard_update']);
      expect(toPlayer.mock.calls.filter(([g]) => g === gameId).map(([, to]) => to).sort()).toEqual([userId, rival.userId].sort());
    });

    // The finale is not re-run: a game that is not active gets the board, but
    // no snapshot row and no snapshot.recorded (which drives day-counter and
    // rank achievements).
    it('an adjustment in an ended game refreshes the board without recording a snapshot', async () => {
      const { gameId, userId, gamePlayerId } = await withFill();
      const ended = await app.inject({
        method: 'POST', url: `/admin/games/${gameId}/status`, headers: adminHeaders, payload: { status: 'ended' },
      });
      expect(ended.statusCode, ended.body).toBe(204);
      await quiet();
      const snapshots = async () =>
        (await db.select().from(schema.portfolioSnapshots).where(eq(schema.portfolioSnapshots.gameId, gameId))).length;
      const before = await snapshots();
      clearSockets();
      emit.mockClear();

      const res = await app.inject({
        method: 'PATCH', url: `/admin/players/${gamePlayerId}/cash`, headers: adminHeaders, payload: { cashBalance: 5000 },
      });
      expect(res.statusCode, res.body).toBe(204);
      await quiet();

      expectAdjusted(gameId, userId);
      expect(await snapshots()).toBe(before);
      expect(busNames(gameId)).not.toContain('snapshot.recorded');
    });

    it('removing a player tells them, and everyone gets the board without them', async () => {
      const { gameId, userId, gamePlayerId } = await withFill();
      const res = await app.inject({
        method: 'DELETE', url: `/admin/games/${gameId}/players/${gamePlayerId}`, headers: adminHeaders,
      });
      expect(res.statusCode, res.body).toBe(204);
      await quiet();
      expectAdjusted(gameId, userId);
      const board = socketEvents(gameId)[1];
      expect(board).toMatchObject({ event: 'leaderboard_update' });
      expect(board!.event === 'leaderboard_update' && board!.data.map((e) => e.playerId)).not.toContain(userId);
    });
  });
});

describe('leaderboard throttle — a burst of fills', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('refreshes once more at the end of the window, so the last fill reaches the board', async () => {
    const broadcast = vi.spyOn(GameClientRegistry.prototype, 'broadcast');
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 150 });
    const app = await buildApp({
      db: await createTestDb(),
      provider,
      marketStatusProvider: new MockMarketStatusProvider(),
      logger: false,
      disableBackgroundWork: true,
      disableRateLimit: true,
      limits: { disabled: true },
      leaderboardThrottleMs: 60_000,
      llmClient: null,
      analytics: null,
    });
    try {
      const player = await registerUser(app, `oo-burst-${Math.random().toString(36).slice(2, 10)}`);
      const game = await app.inject({
        method: 'POST',
        url: '/games',
        headers: player.headers,
        payload: { name: 'burst', startDate: '2020-01-01T00:00:00.000Z', endDate: '2099-01-01T00:00:00.000Z', startingBalance: 10000 },
      });
      const gameId = game.json<{ id: string }>().id;
      const boards = () =>
        broadcast.mock.calls.flatMap(([g, e]) => (g === gameId && e.event === 'leaderboard_update' ? [e.data] : []));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      for (let i = 0; i < 2; i++) {
        const res = await app.inject({
          method: 'POST', url: `/games/${gameId}/trades`, headers: player.headers,
          payload: { symbol: 'AAPL', direction: 'buy', quantity: 1 },
        });
        expect(res.statusCode).toBe(201);
        await app.orderAnnouncer.settled();
      }
      // The second buy fell inside the window: deferred, not dropped.
      expect(boards()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await app.orderAnnouncer.settled();
      expect(boards()).toHaveLength(2);
      // The board after the second buy, not a repeat of the first.
      expect(boards().at(-1)![0]).toMatchObject({ cashBalance: 10_000 - 2 * 150 });
    } finally {
      vi.useRealTimers();
      await app.close();
      broadcast.mockRestore();
    }
  });
});
