import { describe, it, expect, vi, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb } from '../helpers/app.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import { MockMarketStatusProvider } from '../helpers/mock-market-status.js';
import { expectCashInvariant, expectReservationInvariant } from '../helpers/invariants.js';
import type { Db } from '../../src/db/index.js';
import { schema } from '../../src/db/index.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { EventBus } from '../../src/events/bus.js';
import type { GameClientRegistry } from '../../src/ws/registry.js';
import type { WsServerEvent } from '@markettrader/shared';
import { meters } from '../../src/observability/telemetry.js';
import { placeWorkingOrder } from '../../src/services/working-order.js';
import { executeTrade } from '../../src/services/trade.js';
import { reservePendingTrade } from '../../src/services/pending-trade.js';
import { runPendingOrdersTick } from '../../src/workers/pending-orders.js';
import { GameLifecycle } from '../../src/services/game-lifecycle.js';
import { OrderAnnouncer } from '../../src/services/order-announcer.js';

async function seedPlayer(db: Db): Promise<{ userId: string; gameId: string; gamePlayerId: string }> {
  const [user] = await db
    .insert(schema.users)
    .values({ username: `ann_${Math.random().toString(36).slice(2, 10)}`, passwordHash: 'x' })
    .returning({ id: schema.users.id });
  const [game] = await db
    .insert(schema.games)
    .values({
      name: 'announce',
      startDate: '2020-01-01T00:00:00.000Z',
      endDate: '2099-01-01T00:00:00.000Z',
      startingBalance: 10_000,
      status: 'active',
      createdBy: user!.id,
    })
    .returning({ id: schema.games.id });
  const [gp] = await db
    .insert(schema.gamePlayers)
    .values({ gameId: game!.id, userId: user!.id, cashBalance: 10_000 })
    .returning({ id: schema.gamePlayers.id });
  return { userId: user!.id, gameId: game!.id, gamePlayerId: gp!.id };
}

/**
 * What one tick announces, in order. Pending (market-closed) and working
 * (limit/stop) orders are announced and metered alike, in the sweep's order;
 * this pins it so that a change to how the tick finds and fills orders cannot
 * change what clients and metrics see.
 */
describe('runPendingOrdersTick — announcements', () => {
  afterEach(() => vi.restoreAllMocks());

  it('announces and meters every outcome, pending settles before working fills', async () => {
    const db = (await createTestDb()) as unknown as Db;
    const [user] = await db
      .insert(schema.users)
      .values({ username: `ann_${Math.random().toString(36).slice(2, 10)}`, passwordHash: 'x' })
      .returning({ id: schema.users.id });
    const [game] = await db
      .insert(schema.games)
      .values({
        name: 'announce',
        startDate: '2020-01-01T00:00:00.000Z',
        endDate: '2099-01-01T00:00:00.000Z',
        startingBalance: 10_000,
        status: 'active',
        createdBy: user!.id,
      })
      .returning({ id: schema.games.id });
    const [gp] = await db
      .insert(schema.gamePlayers)
      .values({ gameId: game!.id, userId: user!.id, cashBalance: 10_000 })
      .returning({ id: schema.gamePlayers.id });
    const gamePlayerId = gp!.id;

    const settles = await reservePendingTrade(db, {
      gamePlayerId, symbol: 'ANNA', direction: 'buy', quantity: 1, reservedPrice: 100,
    });
    const settleCancel = await reservePendingTrade(db, {
      gamePlayerId, symbol: 'ANNB', direction: 'buy', quantity: 10, reservedPrice: 100,
    });
    const [fills] = await placeWorkingOrder(db, {
      gamePlayerId, symbol: 'ANNC', direction: 'buy', quantity: 1,
      orderType: 'limit', timeInForce: 'gtc', limitPrice: 50,
    });
    const [fillCancel] = await placeWorkingOrder(db, {
      gamePlayerId, symbol: 'ANND', direction: 'buy', quantity: 10,
      orderType: 'stop', timeInForce: 'gtc', stopPrice: 100, referencePrice: 90,
    });

    const provider = new MockStockProvider();
    provider.setQuote('ANNA', { price: 100 });
    provider.setQuote('ANNB', { price: 5_000 });
    provider.setQuote('ANNC', { price: 40 });
    provider.setQuote('ANND', { price: 10_000 });

    const sent: WsServerEvent[] = [];
    const registry = {
      broadcast: (gameId: string, event: WsServerEvent) => {
        if (gameId === game!.id) sent.push(event);
      },
      sendToPlayer: (gameId: string, _userId: string, event: WsServerEvent) => {
        if (gameId === game!.id) sent.push(event);
      },
    } as unknown as GameClientRegistry;
    const bus = new EventBus();
    const executed: Array<{ tradeId: string; origin: string }> = [];
    bus.on('trade.executed', (e) => {
      if (e.gamePlayerId === gamePlayerId) executed.push({ tradeId: e.tradeId, origin: e.origin });
    });
    const metered = vi.spyOn(meters.pendingOrdersSettled, 'add');

    const announcer = new OrderAnnouncer({ db, provider, registry, bus, leaderboardThrottleMs: 0 });
    await runPendingOrdersTick({
      db,
      provider,
      marketStatusProvider: new MockMarketStatusProvider(),
      announcer,
      lifecycle: new GameLifecycle({ db, bus, config: RuntimeConfig.fromEnvironment() }),
      config: RuntimeConfig.fromEnvironment(),
    });

    await announcer.settled();
    // One refresh for the game, after every order event of the tick.
    expect(sent.map((e) => e.event)).toEqual([
      'trade_executed',
      'order_cancelled',
      'trade_executed',
      'order_cancelled',
      'leaderboard_update',
    ]);
    const orderEvents = sent.slice(0, -1);
    const executedAt = async (id: string) => {
      const [row] = await db
        .select({ at: schema.trades.executedAt })
        .from(schema.trades)
        .where(eq(schema.trades.id, id));
      return row!.at;
    };
    expect(orderEvents[0]).toEqual({
      event: 'trade_executed',
      data: {
        playerId: user!.id,
        symbol: 'ANNA',
        direction: 'buy',
        quantity: 1,
        price: 100,
        executedAt: await executedAt(settles.id),
      },
    });
    expect(orderEvents[1]).toEqual({
      event: 'order_cancelled',
      data: { playerId: user!.id, tradeId: settleCancel.id, reason: 'INSUFFICIENT_FUNDS_AT_SETTLE' },
    });
    expect(orderEvents[2]).toEqual({
      event: 'trade_executed',
      data: {
        playerId: user!.id,
        symbol: 'ANNC',
        direction: 'buy',
        quantity: 1,
        price: 40,
        executedAt: await executedAt(fills!.id),
      },
    });
    expect(orderEvents[3]).toEqual({
      event: 'order_cancelled',
      data: { playerId: user!.id, tradeId: fillCancel!.id, reason: 'INSUFFICIENT_FUNDS_AT_FILL' },
    });

    expect(executed).toEqual([
      { tradeId: settles.id, origin: 'settler' },
      { tradeId: fills!.id, origin: 'settler' },
    ]);
    // With no SDK registered every counter is the same no-op instance, so the
    // spy sees all of them; the settle counter is the one keyed by `outcome`.
    const outcomes = metered.mock.calls.map((c) => c[1]).filter((a) => a != null && 'outcome' in a);
    expect(outcomes).toEqual([
      { outcome: 'filled' },
      { outcome: 'cancelled' },
      { outcome: 'filled' },
      { outcome: 'cancelled' },
    ]);

    const [cancelledPending] = await db
      .select({ status: schema.trades.status, reason: schema.trades.cancelReason })
      .from(schema.trades)
      .where(eq(schema.trades.id, settleCancel.id));
    expect(cancelledPending).toEqual({ status: 'cancelled', reason: 'INSUFFICIENT_FUNDS_AT_SETTLE' });

    expect(sent.at(-1)).toEqual({
      event: 'leaderboard_update',
      data: [
        {
          rank: 1,
          playerId: user!.id,
          gamePlayerId,
          username: expect.any(String),
          cashBalance: 10_000 - 100 - 40,
          totalValue: 10_000,
        },
      ],
    });

    await expectReservationInvariant(db, [gamePlayerId]);
    await expectCashInvariant(db, [gamePlayerId]);
  });
  it('never waits on the leaderboard throttle: the refresh it owes is deferred and the tick returns', async () => {
    const db = (await createTestDb()) as unknown as Db;
    const { gameId, gamePlayerId } = await seedPlayer(db);
    const [order] = await placeWorkingOrder(db, {
      gamePlayerId, symbol: 'ANNW', direction: 'buy', quantity: 1,
      orderType: 'limit', timeInForce: 'gtc', limitPrice: 50,
    });
    const provider = new MockStockProvider();
    provider.setQuote('ANNW', { price: 40 });
    const sent: WsServerEvent[] = [];
    const registry = {
      broadcast: (g: string, event: WsServerEvent) => {
        if (g === gameId) sent.push(event);
      },
      sendToPlayer: (g: string, _userId: string, event: WsServerEvent) => {
        if (g === gameId) sent.push(event);
      },
    } as unknown as GameClientRegistry;
    const bus = new EventBus();
    const announcer = new OrderAnnouncer({ db, provider, registry, bus, leaderboardThrottleMs: 60_000 });
    // A refresh has just run for this game, so the tick's fill falls inside the window.
    const earlier = await executeTrade(db, { gamePlayerId, symbol: 'ANNW', direction: 'buy', quantity: 1, price: 40 });
    await announcer.announce({ kind: 'filled', result: earlier, origin: 'player' });
    await announcer.settled();
    expect(sent.filter((e) => e.event === 'leaderboard_update')).toHaveLength(1);

    const tick = runPendingOrdersTick({
      db,
      provider,
      marketStatusProvider: new MockMarketStatusProvider(),
      announcer,
      lifecycle: new GameLifecycle({ db, bus, config: RuntimeConfig.fromEnvironment() }),
      config: RuntimeConfig.fromEnvironment(),
    });
    const outcome = await Promise.race([
      tick.then(() => 'returned'),
      new Promise((r) => setTimeout(() => r('waited'), 2_000)),
    ]);
    expect(outcome).toBe('returned');
    const [row] = await db.select({ status: schema.trades.status }).from(schema.trades).where(eq(schema.trades.id, order!.id));
    expect(row?.status).toBe('executed');
    expect(sent.filter((e) => e.event === 'leaderboard_update')).toHaveLength(1);
    await announcer.close();
  });
});
