import { describe, it, expect, afterEach, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestDb } from '../helpers/app.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import { MockMarketStatusProvider } from '../helpers/mock-market-status.js';
import { expectCashInvariant, expectReservationInvariant } from '../helpers/invariants.js';
import type { Db } from '../../src/db/index.js';
import { schema } from '../../src/db/index.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { EventBus } from '../../src/events/bus.js';
import type { PositionClosedEvent } from '../../src/events/types.js';
import { executeTrade } from '../../src/services/trade.js';
import { placeWorkingOrder } from '../../src/services/working-order.js';
import { reservePendingTrade } from '../../src/services/pending-trade.js';
import { getMarks, updateMarks } from '../../src/services/position-high-water.js';
import { runPendingOrdersTick } from '../../src/workers/pending-orders.js';
import { OrderAnnouncer } from '../../src/services/order-announcer.js';
import { GameLifecycle } from '../../src/services/game-lifecycle.js';

const START = 10_000;
const HOUR_MS = 3_600_000;

/**
 * Sells that fill from an order used to record nothing about the position they
 * closed: zero realized P&L, no close stats, no `position.closed`. Each kind of
 * order is driven through the real worker tick here, because that is where the
 * old code substituted a zeroed result.
 */
describe('runPendingOrdersTick — every sell records the close', () => {
  let seeded: { db: Db; gamePlayerIds: string[] } | null = null;

  afterEach(async () => {
    const checked = seeded;
    seeded = null;
    if (checked) {
      await expectReservationInvariant(checked.db, checked.gamePlayerIds);
      await expectCashInvariant(checked.db, checked.gamePlayerIds);
    }
  });

  async function setup() {
    const db = (await createTestDb()) as unknown as Db;
    const [user] = await db
      .insert(schema.users)
      .values({ username: `tick_${Math.random().toString(36).slice(2, 10)}`, passwordHash: 'x' })
      .returning({ id: schema.users.id });
    const [game] = await db
      .insert(schema.games)
      .values({
        name: 'tick',
        startDate: '2020-01-01T00:00:00.000Z',
        endDate: '2099-01-01T00:00:00.000Z',
        startingBalance: START,
        status: 'active',
        createdBy: user!.id,
      })
      .returning({ id: schema.games.id });
    const [gp] = await db
      .insert(schema.gamePlayers)
      .values({ gameId: game!.id, userId: user!.id, cashBalance: START })
      .returning({ id: schema.gamePlayers.id });
    const gamePlayerId = gp!.id;
    seeded = { db, gamePlayerIds: [gamePlayerId] };

    const provider = new MockStockProvider();
    const bus = new EventBus();
    const closes: PositionClosedEvent[] = [];
    // The file's tests share one database, so a tick also fills other tests'
    // leftovers; only this player's events count.
    bus.on('position.closed', (e) => {
      if (e.gamePlayerId === gamePlayerId) closes.push(e);
    });
    const tick = () =>
      runPendingOrdersTick({
        db,
        provider,
        marketStatusProvider: new MockMarketStatusProvider(),
        announcer: new OrderAnnouncer({ db, provider, bus, leaderboardThrottleMs: 0 }),
        lifecycle: new GameLifecycle({ db, bus, config: RuntimeConfig.fromEnvironment() }),
        config: RuntimeConfig.fromEnvironment(),
      });
    return { db, gamePlayerId, provider, closes, tick };
  }

  /** Buys at a fill time one hour back, so the close has a hold duration to report. */
  const boughtAnHourAgo = (db: Db, gamePlayerId: string, symbol: string, quantity: number, price: number) =>
    executeTrade(db, {
      gamePlayerId,
      symbol,
      direction: 'buy',
      quantity,
      price,
      executedAt: new Date(Date.now() - HOUR_MS).toISOString(),
    });

  async function statsOf(db: Db, gamePlayerId: string) {
    const [row] = await db
      .select({
        realizedPnl: schema.gamePlayerStats.realizedPnl,
        wins: schema.gamePlayerStats.winningClosedPositions,
        losses: schema.gamePlayerStats.losingClosedPositions,
      })
      .from(schema.gamePlayerStats)
      .where(eq(schema.gamePlayerStats.gamePlayerId, gamePlayerId));
    return row && { realizedPnl: Number(row.realizedPnl), wins: row.wins, losses: row.losses };
  }

  async function holdingOf(db: Db, gamePlayerId: string, symbol: string) {
    const [row] = await db
      .select()
      .from(schema.portfolios)
      .where(and(eq(schema.portfolios.gamePlayerId, gamePlayerId), eq(schema.portfolios.symbol, symbol)));
    return row;
  }

  it('a stop sell that closes the position at a loss', async () => {
    const { db, gamePlayerId, provider, closes, tick } = await setup();
    await boughtAnHourAgo(db, gamePlayerId, 'TKST', 10, 100);
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'TKST',
      direction: 'sell',
      quantity: 10,
      orderType: 'stop',
      timeInForce: 'gtc',
      stopPrice: 90,
      referencePrice: 100,
    });
    provider.setQuote('TKST', { price: 85 });

    await tick();

    expect(await holdingOf(db, gamePlayerId, 'TKST')).toBeUndefined();
    expect(await statsOf(db, gamePlayerId)).toEqual({ realizedPnl: -150, wins: 0, losses: 1 });
    await vi.waitFor(() => expect(closes).toHaveLength(1));
    expect(closes[0]).toMatchObject({ symbol: 'TKST', quantity: 10, realizedPnl: -150, fullyClosed: true });
    expect(closes[0]!.realizedPnlPct).toBeCloseTo(-0.15, 10);
    expect(closes[0]!.holdDurationMs).toBeGreaterThanOrEqual(HOUR_MS);
    expect(closes[0]!.holdDurationMs).toBeLessThan(HOUR_MS + 60_000);
  });

  it('a market-closed sell settling part of the position at a gain', async () => {
    const { db, gamePlayerId, provider, closes, tick } = await setup();
    await boughtAnHourAgo(db, gamePlayerId, 'TKPD', 10, 100);
    await reservePendingTrade(db, {
      gamePlayerId,
      symbol: 'TKPD',
      direction: 'sell',
      quantity: 4,
      reservedPrice: 100,
    });
    provider.setQuote('TKPD', { price: 130 });

    await tick();

    expect(await holdingOf(db, gamePlayerId, 'TKPD')).toMatchObject({
      quantity: 6,
      reservedQuantity: 0,
      avgCostBasis: 100,
    });
    expect(await statsOf(db, gamePlayerId)).toEqual({ realizedPnl: 120, wins: 1, losses: 0 });
    await vi.waitFor(() => expect(closes).toHaveLength(1));
    expect(closes[0]).toMatchObject({ symbol: 'TKPD', quantity: 4, realizedPnl: 120, fullyClosed: false });
    expect(closes[0]!.realizedPnlPct).toBeCloseTo(0.3, 10);
    expect(closes[0]!.holdDurationMs).toBeGreaterThanOrEqual(HOUR_MS);
  });

  it("a bracket's take-profit leg", async () => {
    const { db, gamePlayerId, provider, closes, tick } = await setup();
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'TKBR',
      direction: 'buy',
      quantity: 10,
      orderType: 'bracket',
      timeInForce: 'gtc',
      limitPrice: 100,
      takeProfitPrice: 120,
      stopLossPrice: 90,
    });
    provider.setQuote('TKBR', { price: 100 });
    await tick();
    expect(await holdingOf(db, gamePlayerId, 'TKBR')).toMatchObject({ quantity: 10, avgCostBasis: 100 });
    expect(closes).toHaveLength(0);

    provider.setQuote('TKBR', { price: 121 });
    await tick();

    expect(await holdingOf(db, gamePlayerId, 'TKBR')).toBeUndefined();
    expect(await statsOf(db, gamePlayerId)).toEqual({ realizedPnl: 210, wins: 1, losses: 0 });
    await vi.waitFor(() => expect(closes).toHaveLength(1));
    expect(closes[0]).toMatchObject({ symbol: 'TKBR', quantity: 10, realizedPnl: 210, fullyClosed: true });
    expect(closes[0]!.realizedPnlPct).toBeCloseTo(0.21, 10);
  });

  it('a full close through an order takes the marks with it and reports the trough they held', async () => {
    const { db, gamePlayerId, provider, closes, tick } = await setup();
    await boughtAnHourAgo(db, gamePlayerId, 'TKMK', 10, 100);
    // The position sat 25% under water at some point during the hold.
    await updateMarks(db, gamePlayerId, [{ symbol: 'TKMK', currentPrice: 75, quantity: 10, avgCostBasis: 100 }]);
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'TKMK',
      direction: 'sell',
      quantity: 10,
      orderType: 'limit',
      timeInForce: 'gtc',
      limitPrice: 110,
    });
    provider.setQuote('TKMK', { price: 111 });

    await tick();

    // Gone as soon as the tick returns: deleted in the fill's transaction, not
    // by the event emitter afterwards.
    expect(await getMarks(db, gamePlayerId, 'TKMK')).toBeUndefined();
    await vi.waitFor(() => expect(closes).toHaveLength(1));
    expect(closes[0]).toMatchObject({ symbol: 'TKMK', fullyClosed: true, troughPnlPct: -0.25 });
  });

  it('a partial sell through an order leaves the marks in place', async () => {
    const { db, gamePlayerId, provider, closes, tick } = await setup();
    await boughtAnHourAgo(db, gamePlayerId, 'TKPM', 10, 100);
    await updateMarks(db, gamePlayerId, [{ symbol: 'TKPM', currentPrice: 75, quantity: 10, avgCostBasis: 100 }]);
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'TKPM',
      direction: 'sell',
      quantity: 4,
      orderType: 'limit',
      timeInForce: 'gtc',
      limitPrice: 110,
    });
    provider.setQuote('TKPM', { price: 111 });

    await tick();

    expect(await getMarks(db, gamePlayerId, 'TKPM')).toMatchObject({ troughPnlPct: -0.25 });
    await vi.waitFor(() => expect(closes).toHaveLength(1));
    expect(closes[0]).toMatchObject({ symbol: 'TKPM', fullyClosed: false, troughPnlPct: -0.25 });
  });

  it('a limit sell on a position built from two buys uses its average cost', async () => {
    const { db, gamePlayerId, provider, closes, tick } = await setup();
    await boughtAnHourAgo(db, gamePlayerId, 'TKAV', 100, 80);
    await executeTrade(db, { gamePlayerId, symbol: 'TKAV', direction: 'buy', quantity: 50, price: 20 });
    // 150 shares at an average of 60.
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'TKAV',
      direction: 'sell',
      quantity: 150,
      orderType: 'limit',
      timeInForce: 'gtc',
      limitPrice: 70,
    });
    provider.setQuote('TKAV', { price: 72 });

    await tick();

    expect(await statsOf(db, gamePlayerId)).toEqual({ realizedPnl: 1800, wins: 1, losses: 0 });
    await vi.waitFor(() => expect(closes).toHaveLength(1));
    expect(closes[0]).toMatchObject({ quantity: 150, realizedPnl: 1800, fullyClosed: true });
    expect(closes[0]!.realizedPnlPct).toBeCloseTo(0.2, 10);
    // Dated from the buy that opened the position, not the add-on.
    expect(closes[0]!.holdDurationMs).toBeGreaterThanOrEqual(HOUR_MS);
  });
});
