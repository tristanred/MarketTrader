import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { createIsolatedTestDb } from '../helpers/isolated-db.js';
import { expectCashInvariant, expectReservationInvariant } from '../helpers/invariants.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import { availableShares, placeWorkingOrder } from '../../src/services/working-order.js';
import { reservePendingTrade } from '../../src/services/pending-trade.js';
import { fillOpenOrder } from '../../src/services/trade.js';
import { HoldingInvariantError } from '../../src/services/holdings.js';
import { getOpenOrderSymbols } from '../../src/services/open-order.js';
import {
  cancelOpenOrder,
  cancelOpenOrdersInEndedGames,
  EndedGameCursor,
  cancelOpenOrdersInGame,
  expireDayOrders,
  OpenOrderNotFoundError,
  sweepOpenOrders,
  SweepRotation,
} from '../../src/services/order-lifecycle.js';
import { CachedProvider } from '../../src/providers/cached-provider.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import type { StockQuote } from '@markettrader/shared';
import { schema } from '../../src/db/index.js';

type Db = Awaited<ReturnType<typeof createIsolatedTestDb>>['db'];

/**
 * The order lifecycle through its interface: place → sweep → fill, cancel or
 * expire. Each test gets a database of its own, so a sweep's outcomes and the
 * reservation check after the test are exactly this test's orders.
 */
let current: {
  db: Db;
  dispose: () => Promise<void>;
  corrupted: boolean;
  balanceSetByHand: string[];
} | null = null;
beforeEach(async () => {
  current = { ...(await createIsolatedTestDb()), corrupted: false, balanceSetByHand: [] };
});
afterEach(async () => {
  if (!current) return;
  try {
    // Whatever a test does to its orders, each holding must end up reserving
    // exactly what its open sells ask for — unless it broke one on purpose —
    // and every balance must replay from the player's trades and open orders.
    if (!current.corrupted) await expectReservationInvariant(current.db);
    const players = await current.db.select({ id: schema.gamePlayers.id }).from(schema.gamePlayers);
    await expectCashInvariant(
      current.db,
      players.map((p) => p.id),
      { balanceSetByHand: current.balanceSetByHand },
    );
  } finally {
    await current.dispose();
    current = null;
  }
});

/** For tests that break a holding on purpose: skips the invariant check they set out to violate. */
function corruptedOnPurpose(): void {
  if (current) current.corrupted = true;
}

/** Sets a player's balance directly; no trade explains it, so the cash replay skips them. */
async function setCashByHand(db: Db, gamePlayerId: string, cash: number): Promise<void> {
  await db.update(schema.gamePlayers).set({ cashBalance: cash }).where(eq(schema.gamePlayers.id, gamePlayerId));
  current?.balanceSetByHand.push(gamePlayerId);
}

/** Adds a player, in a game of their own, to this test's database. */
async function seed(opts: { cash?: number } = {}): Promise<{ db: Db; gamePlayerId: string; gameId: string }> {
  const db = current!.db;
  const [user] = await db
    .insert(schema.users)
    .values({ username: `u_${Math.random().toString(36).slice(2, 10)}`, passwordHash: 'x' })
    .returning({ id: schema.users.id });
  if (!user) throw new Error('seed user');
  const [game] = await db
    .insert(schema.games)
    .values({
      name: 'g',
      startDate: '2020-01-01T00:00:00.000Z',
      endDate: '2099-01-01T00:00:00.000Z',
      startingBalance: opts.cash ?? 10000,
      status: 'active',
      createdBy: user.id,
    })
    .returning({ id: schema.games.id });
  if (!game) throw new Error('seed game');
  const [gp] = await db
    .insert(schema.gamePlayers)
    .values({ gameId: game.id, userId: user.id, cashBalance: opts.cash ?? 10000 })
    .returning({ id: schema.gamePlayers.id });
  if (!gp) throw new Error('seed gp');
  return { db, gamePlayerId: gp.id, gameId: game.id };
}

async function getHolding(db: Db, gamePlayerId: string, symbol: string) {
  const [h] = await db
    .select()
    .from(schema.portfolios)
    .where(and(eq(schema.portfolios.gamePlayerId, gamePlayerId), eq(schema.portfolios.symbol, symbol)));
  return h;
}

async function holdingOf(db: Db, gamePlayerId: string) {
  const [row] = await db.select().from(schema.portfolios).where(eq(schema.portfolios.gamePlayerId, gamePlayerId));
  return row;
}

async function seedHolding(db: Db, gamePlayerId: string, symbol: string, qty: number, basis = 50): Promise<void> {
  await db.insert(schema.portfolios).values({ gamePlayerId, symbol, quantity: qty, avgCostBasis: basis });
}

async function getCash(db: Db, gamePlayerId: string): Promise<number> {
  const [p] = await db
    .select({ c: schema.gamePlayers.cashBalance })
    .from(schema.gamePlayers)
    .where(eq(schema.gamePlayers.id, gamePlayerId));
  return Number(p?.c ?? 0);
}

async function getQty(db: Db, gamePlayerId: string, _symbol: string): Promise<number> {
  return (await holdingOf(db, gamePlayerId))?.quantity ?? 0;
}

async function getSymbolQty(db: Db, gamePlayerId: string, symbol: string): Promise<number> {
  return (await getHolding(db, gamePlayerId, symbol))?.quantity ?? 0;
}

async function tradeOf(db: Db, id: string) {
  const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, id));
  return row!;
}

describe('cancelOpenOrder — pending orders', () => {
  it('refunds cash on a buy and marks row cancelled', async () => {
    const { db, gamePlayerId } = await seed();
    const pending = await reservePendingTrade(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 5,
      reservedPrice: 100,
    });
    await cancelOpenOrder(db, { gamePlayerId, tradeId: pending.id, reason: 'USER_CANCELLED' });
    const [player] = await db
      .select({ cash: schema.gamePlayers.cashBalance })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.id, gamePlayerId));
    expect(Number(player?.cash)).toBe(10000);
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, pending.id));
    expect(row?.status).toBe('cancelled');
    expect(row?.cancelledAt).not.toBeNull();
  });

  it('releases the reserved shares on a sell cancel', async () => {
    const { db, gamePlayerId } = await seed();
    await db.insert(schema.portfolios).values({
      gamePlayerId,
      symbol: 'AAPL',
      quantity: 10,
      avgCostBasis: 90,
    });
    const pending = await reservePendingTrade(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'sell',
      quantity: 4,
      reservedPrice: 110,
    });
    await cancelOpenOrder(db, { gamePlayerId, tradeId: pending.id, reason: 'USER_CANCELLED' });
    expect(await holdingOf(db, gamePlayerId)).toMatchObject({ quantity: 10, reservedQuantity: 0, avgCostBasis: 90 });
  });

  it('cancelling a queued sell of a whole position keeps its cost basis and open date', async () => {
    const { db, gamePlayerId } = await seed();
    const openedAt = '2026-11-01T14:30:00.000Z';
    await db.insert(schema.portfolios).values({ gamePlayerId, symbol: 'AAPL', quantity: 10, avgCostBasis: 90, openedAt });
    const pending = await reservePendingTrade(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'sell',
      quantity: 10,
      reservedPrice: 110,
    });

    await cancelOpenOrder(db, { gamePlayerId, tradeId: pending.id, reason: 'USER_CANCELLED' });

    // The old model re-created the row at the order's reference price (110).
    expect(await holdingOf(db, gamePlayerId)).toMatchObject({
      quantity: 10,
      reservedQuantity: 0,
      avgCostBasis: 90,
      openedAt,
    });
  });

  it('throws OpenOrderNotFoundError for unknown id', async () => {
    const { db, gamePlayerId } = await seed();
    await expect(
      cancelOpenOrder(db, { gamePlayerId, tradeId: 'nonexistent', reason: 'USER_CANCELLED' }),
    ).rejects.toBeInstanceOf(OpenOrderNotFoundError);
  });
});

describe('sweepOpenOrders — pending orders', () => {
  let env: { db: Awaited<ReturnType<typeof seed>>['db']; gamePlayerId: string };
  beforeEach(async () => {
    env = await seed();
  });

  it('fills a pending buy at the fresh quote price and adjusts cash', async () => {
    const { db, gamePlayerId } = env;
    const pending = await reservePendingTrade(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 5,
      reservedPrice: 100, // reserved 500
    });
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 90 }); // cheaper at open → refund

    await sweepOpenOrders(db, provider);

    const [player] = await db
      .select({ cash: schema.gamePlayers.cashBalance })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.id, gamePlayerId));
    expect(Number(player?.cash)).toBe(9550); // 9500 reserved + (500-450)
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, pending.id));
    expect(row?.status).toBe('executed');
    expect(Number(row?.price)).toBe(90);
  });

  it('cancels and refunds when actual cost exceeds reservation + remaining cash', async () => {
    const { db, gamePlayerId } = env;
    // Drain cash so the buy can't be topped up. Place buy first, then null out the rest.
    const pending = await reservePendingTrade(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 5,
      reservedPrice: 100, // reserved 500; remaining = 9500
    });
    await setCashByHand(db, gamePlayerId, 0); // simulate the player spending everything else

    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 200 }); // 5*200 = 1000 > 0 + 500

    await sweepOpenOrders(db, provider);

    const [player] = await db
      .select({ cash: schema.gamePlayers.cashBalance })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.id, gamePlayerId));
    // Cash was 0 after drain; reservation refunded → 500
    expect(Number(player?.cash)).toBe(500);
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, pending.id));
    expect(row?.status).toBe('cancelled');
  });

  it('reports why an unaffordable buy was cancelled, on the row and in the outcome', async () => {
    const { db, gamePlayerId } = env;
    const pending = await reservePendingTrade(db, {
      gamePlayerId,
      symbol: 'SETA',
      direction: 'buy',
      quantity: 5,
      reservedPrice: 100,
    });
    await setCashByHand(db, gamePlayerId, 0);
    const provider = new MockStockProvider();
    provider.setQuote('SETA', { price: 200 });

    const outcomes = await sweepOpenOrders(db, provider);

    expect(outcomes).toContainEqual({
      kind: 'cancelled',
      stage: 'pending',
      tradeId: pending.id,
      gamePlayerId,
      reason: 'INSUFFICIENT_FUNDS_AT_SETTLE',
    });
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, pending.id));
    expect(row?.cancelReason).toBe('INSUFFICIENT_FUNDS_AT_SETTLE');
  });

  it('opens the position and counts the trade once when a pending buy settles', async () => {
    const { db, gamePlayerId } = env;
    const pending = await reservePendingTrade(db, {
      gamePlayerId,
      symbol: 'SETB',
      direction: 'buy',
      quantity: 5,
      reservedPrice: 100,
    });
    const provider = new MockStockProvider();
    provider.setQuote('SETB', { price: 90 });

    const outcomes = await sweepOpenOrders(db, provider);

    const mine = outcomes.find((o) => o.kind === 'filled' && o.trade.id === pending.id);
    expect(mine?.kind).toBe('filled');
    if (mine?.kind !== 'filled') throw new Error('expected an executed outcome');
    expect(mine.trade).toMatchObject({ symbol: 'SETB', direction: 'buy', quantity: 5, price: 90 });
    expect(mine.result.distinctSymbols).toBe(1);

    const [holding] = await db
      .select()
      .from(schema.portfolios)
      .where(eq(schema.portfolios.gamePlayerId, gamePlayerId));
    expect(holding).toMatchObject({ symbol: 'SETB', quantity: 5, avgCostBasis: 90 });
    expect(holding?.openedAt).toBe(mine.trade.executedAt);

    const [stats] = await db
      .select({ totalTrades: schema.gamePlayerStats.totalTrades })
      .from(schema.gamePlayerStats)
      .where(eq(schema.gamePlayerStats.gamePlayerId, gamePlayerId));
    expect(stats?.totalTrades).toBe(1);
  });

  it('leaves an order pending when its quote is unavailable, and still settles the others', async () => {
    const { db, gamePlayerId } = env;
    const stuck = await reservePendingTrade(db, {
      gamePlayerId,
      symbol: 'SETC',
      direction: 'buy',
      quantity: 1,
      reservedPrice: 10,
    });
    const fine = await reservePendingTrade(db, {
      gamePlayerId,
      symbol: 'SETD',
      direction: 'buy',
      quantity: 1,
      reservedPrice: 10,
    });
    const provider = new MockStockProvider();
    provider.setError('SETC', 'PROVIDER_ERROR');
    provider.setQuote('SETD', { price: 10 });

    await sweepOpenOrders(db, provider);

    const [stuckRow] = await db.select().from(schema.trades).where(eq(schema.trades.id, stuck.id));
    const [fineRow] = await db.select().from(schema.trades).where(eq(schema.trades.id, fine.id));
    expect(stuckRow?.status).toBe('pending');
    expect(fineRow?.status).toBe('executed');
  });

  it('a pending sell settle credits cash and takes the shares out of the holding', async () => {
    const { db, gamePlayerId } = env;
    await db.insert(schema.portfolios).values({
      gamePlayerId,
      symbol: 'AAPL',
      quantity: 10,
      avgCostBasis: 90,
    });
    await reservePendingTrade(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'sell',
      quantity: 4,
      reservedPrice: 110,
    });
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 120 });

    await sweepOpenOrders(db, provider);

    const [player] = await db
      .select({ cash: schema.gamePlayers.cashBalance })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.id, gamePlayerId));
    expect(Number(player?.cash)).toBe(10000 + 4 * 120);
    expect(await holdingOf(db, gamePlayerId)).toMatchObject({ quantity: 6, reservedQuantity: 0, avgCostBasis: 90 });
  });

  it('a pending sell of the whole position closes it when it settles', async () => {
    const { db, gamePlayerId } = env;
    await db.insert(schema.portfolios).values({ gamePlayerId, symbol: 'SETE', quantity: 10, avgCostBasis: 90 });
    await reservePendingTrade(db, {
      gamePlayerId,
      symbol: 'SETE',
      direction: 'sell',
      quantity: 10,
      reservedPrice: 110,
    });
    const provider = new MockStockProvider();
    provider.setQuote('SETE', { price: 120 });

    await sweepOpenOrders(db, provider);

    expect(await holdingOf(db, gamePlayerId)).toBeUndefined();
  });

  it('reports a sell whose holding is broken, and still settles the others', async () => {
    const broken = env;
    const fine = await seed();
    const { db } = broken;
    const queue = (gamePlayerId: string) =>
      reservePendingTrade(db, { gamePlayerId, symbol: 'SETF', direction: 'sell', quantity: 10, reservedPrice: 110 });
    await db.insert(schema.portfolios).values([
      { gamePlayerId: broken.gamePlayerId, symbol: 'SETF', quantity: 10, avgCostBasis: 90 },
      { gamePlayerId: fine.gamePlayerId, symbol: 'SETF', quantity: 10, avgCostBasis: 90 },
    ]);
    const brokenOrder = await queue(broken.gamePlayerId);
    const fineOrder = await queue(fine.gamePlayerId);
    await db
      .update(schema.portfolios)
      .set({ reservedQuantity: 0 })
      .where(eq(schema.portfolios.gamePlayerId, broken.gamePlayerId));
    const provider = new MockStockProvider();
    provider.setQuote('SETF', { price: 120 });

    const outcomes = await sweepOpenOrders(db, provider);

    const failed = outcomes.find((o) => o.kind === 'failed' && o.tradeId === brokenOrder.id);
    expect(failed?.kind === 'failed' && failed.error).toBeInstanceOf(HoldingInvariantError);
    expect(outcomes.some((o) => o.kind === 'filled' && o.trade.id === fineOrder.id)).toBe(true);
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, brokenOrder.id));
    expect(row?.status).toBe('pending');
    corruptedOnPurpose();
  });
});


describe('cancelOpenOrder — working orders', () => {
  it('refunds cash on a buy cancel', async () => {
    const { db, gamePlayerId } = await seed();
    const [order] = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 5,
      orderType: 'limit',
      timeInForce: 'day',
      limitPrice: 100,
    });
    await cancelOpenOrder(db, { gamePlayerId, tradeId: order!.id, reason: 'USER_CANCELLED' });
    expect(await getCash(db, gamePlayerId)).toBe(10000);
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, order!.id));
    expect(row?.status).toBe('cancelled');
    expect(row?.cancelReason).toBe('USER_CANCELLED');
  });

  it('releases the reserved shares on a sell cancel', async () => {
    const { db, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'AAPL', 10);
    const [order] = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'sell',
      quantity: 4,
      orderType: 'limit',
      timeInForce: 'day',
      limitPrice: 110,
    });
    await cancelOpenOrder(db, { gamePlayerId, tradeId: order!.id, reason: 'USER_CANCELLED' });
    expect(await getHolding(db, gamePlayerId, 'AAPL')).toMatchObject({ quantity: 10, reservedQuantity: 0 });
    expect(await availableShares(db, gamePlayerId, 'AAPL')).toBe(10);
  });

  it('cancelling a stop on a whole position leaves its cost basis and open date untouched', async () => {
    const { db, gamePlayerId } = await seed();
    const openedAt = '2026-11-01T14:30:00.000Z';
    await db
      .insert(schema.portfolios)
      .values({ gamePlayerId, symbol: 'COST', quantity: 150, avgCostBasis: 85.985, openedAt });
    const [order] = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'COST',
      direction: 'sell',
      quantity: 150,
      orderType: 'stop',
      timeInForce: 'gtc',
      stopPrice: 70,
      referencePrice: 80,
    });

    await cancelOpenOrder(db, { gamePlayerId, tradeId: order!.id, reason: 'USER_CANCELLED' });

    // The old model re-created the row at the stop price, with no open date.
    expect(await getHolding(db, gamePlayerId, 'COST')).toMatchObject({
      quantity: 150,
      reservedQuantity: 0,
      avgCostBasis: 85.985,
      openedAt,
    });
  });

  it('refuses to cancel an order whose shares the holding does not reserve', async () => {
    const { db, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'BRKN', 10);
    const [order] = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'BRKN',
      direction: 'sell',
      quantity: 4,
      orderType: 'limit',
      timeInForce: 'day',
      limitPrice: 110,
    });
    const corrupt = { reservedQuantity: 0 };
    await db.update(schema.portfolios).set(corrupt).where(eq(schema.portfolios.gamePlayerId, gamePlayerId));

    await expect(cancelOpenOrder(db, { gamePlayerId, tradeId: order!.id, reason: 'USER_CANCELLED' })).rejects.toBeInstanceOf(HoldingInvariantError);

    // Nothing was repaired or clamped: the order is still open, the holding as it was.
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, order!.id));
    expect(row?.status).toBe('working');
    expect(await getHolding(db, gamePlayerId, 'BRKN')).toMatchObject({ quantity: 10, reservedQuantity: 0 });
    corruptedOnPurpose();
  });

  it('throws OpenOrderNotFoundError for unknown id', async () => {
    const { db, gamePlayerId } = await seed();
    await expect(
      cancelOpenOrder(db, { gamePlayerId, tradeId: 'nonexistent', reason: 'USER_CANCELLED' }),
    ).rejects.toBeInstanceOf(OpenOrderNotFoundError);
  });
});

describe('sweepOpenOrders — limit', () => {
  it('fills a limit buy when quote <= limit and credits the position', async () => {
    const { db, gamePlayerId } = await seed();
    const [order] = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 5,
      orderType: 'limit',
      timeInForce: 'day',
      limitPrice: 100,
    });
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 95 });

    const outcomes = await sweepOpenOrders(db, provider);

    expect(outcomes.filter((o) => o.kind === 'filled')).toHaveLength(1);
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, order!.id));
    expect(row?.status).toBe('executed');
    expect(Number(row?.price)).toBe(95);
    // Buy reserved 500 at 100; filled at 95 → refund 25
    expect(await getCash(db, gamePlayerId)).toBe(9525);
    expect(await getQty(db, gamePlayerId, 'AAPL')).toBe(5);
  });

  it('does not fill a limit buy when quote > limit', async () => {
    const { db, gamePlayerId } = await seed();
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 5,
      orderType: 'limit',
      timeInForce: 'day',
      limitPrice: 100,
    });
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 105 });

    const outcomes = await sweepOpenOrders(db, provider);
    expect(outcomes).toHaveLength(0);
  });

  it('fills a limit sell when quote >= limit', async () => {
    const { db, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'AAPL', 10);
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'sell',
      quantity: 4,
      orderType: 'limit',
      timeInForce: 'day',
      limitPrice: 110,
    });
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 115 });

    const outcomes = await sweepOpenOrders(db, provider);
    expect(outcomes.filter((o) => o.kind === 'filled')).toHaveLength(1);
    expect(await getCash(db, gamePlayerId)).toBe(10000 + 4 * 115);
  });
});

describe('sweepOpenOrders — stop', () => {
  it('stop sell on gap-down fills at the (lower) quote, not the stop price', async () => {
    const { db, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'AAPL', 10);
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'sell',
      quantity: 4,
      orderType: 'stop',
      timeInForce: 'day',
      stopPrice: 100,
      referencePrice: 110,
    });
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 92 });

    const outcomes = await sweepOpenOrders(db, provider);
    const filled = outcomes.filter(
      (o): o is Extract<typeof o, { kind: 'filled' }> => o.kind === 'filled',
    );
    expect(filled).toHaveLength(1);
    expect(filled[0]!.trade.price).toBe(92);
    expect(await getCash(db, gamePlayerId)).toBe(10000 + 4 * 92);
  });

  it('stop buy on gap-up cancels when reserved cash is insufficient', async () => {
    const { db, gamePlayerId } = await seed({ cash: 600 });
    // Reserve at stop=100 × 5 = 500, leaving 100 cash.
    const [order] = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 5,
      orderType: 'stop',
      timeInForce: 'day',
      stopPrice: 100,
      referencePrice: 90,
    });
    expect(await getCash(db, gamePlayerId)).toBe(100);
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 200 }); // gap-up: needs 1000, only have 100+500=600

    const outcomes = await sweepOpenOrders(db, provider);
    expect(outcomes.some((o) => o.kind === 'cancelled')).toBe(true);
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, order!.id));
    expect(row?.status).toBe('cancelled');
    expect(row?.cancelReason).toBe('INSUFFICIENT_FUNDS_AT_FILL');
    // Reservation was refunded
    expect(await getCash(db, gamePlayerId)).toBe(600);
  });
});

describe('sweepOpenOrders — stop_limit', () => {
  it('first cross flips stopTriggeredAt without filling', async () => {
    const { db, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'AAPL', 10);
    const [order] = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'sell',
      quantity: 4,
      orderType: 'stop_limit',
      timeInForce: 'day',
      stopPrice: 100,
      referencePrice: 110,
      limitPrice: 95,
    });
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 99 }); // stop crossed but no fill since 99 < 95-limit-for-sell

    const outcomes = await sweepOpenOrders(db, provider);
    expect(outcomes.some((o) => o.kind === 'triggered')).toBe(true);
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, order!.id));
    expect(row?.status).toBe('working');
    expect(row?.stopTriggeredAt).not.toBeNull();

    // Next tick: price recovers above limit → fills
    provider.setQuote('AAPL', { price: 96 });
    const o2 = await sweepOpenOrders(db, provider);
    expect(o2.filter((o) => o.kind === 'filled')).toHaveLength(1);
  });

  // A throw out of the sweep would lose the outcomes of fills it had already
  // committed, and the tick announces nothing it was not handed.
  it('a stop trigger that cannot be recorded is reported, and the fills before it still are', async () => {
    const { db, gamePlayerId } = await seed();
    const [limit] = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'TRGA',
      direction: 'buy',
      quantity: 1,
      orderType: 'limit',
      timeInForce: 'gtc',
      limitPrice: 50,
    });
    const [stopLimit] = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'TRGB',
      direction: 'buy',
      quantity: 1,
      orderType: 'stop_limit',
      timeInForce: 'gtc',
      stopPrice: 100,
      referencePrice: 90,
      limitPrice: 105,
    });
    const provider = new MockStockProvider();
    provider.setQuote('TRGA', { price: 40 });
    provider.setQuote('TRGB', { price: 110 });
    // The trigger is the sweep's only write outside a transaction.
    vi.spyOn(db, 'update').mockImplementationOnce(() => {
      throw new Error('database unavailable');
    });

    const outcomes = await sweepOpenOrders(db, provider);

    expect(outcomes.map((o) => [o.kind, o.tradeId])).toEqual([
      ['filled', limit!.id],
      ['failed', stopLimit!.id],
    ]);
    vi.restoreAllMocks();
  });
});

describe('sweepOpenOrders — bracket', () => {
  let env: { db: Db; gamePlayerId: string };
  beforeEach(async () => {
    env = await seed({ cash: 100000 });
  });

  it('parent fills first, children wait, then TP fills and SL cancels (OCO)', async () => {
    const { db, gamePlayerId } = env;
    const orders = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 10,
      orderType: 'bracket',
      timeInForce: 'day',
      limitPrice: 100,
      takeProfitPrice: 120,
      stopLossPrice: 90,
    });
    expect(orders).toHaveLength(3);
    const parent = orders.find((o) => o.bracketRole === 'entry')!;
    const tp = orders.find((o) => o.bracketRole === 'take_profit')!;
    const sl = orders.find((o) => o.bracketRole === 'stop_loss')!;

    const provider = new MockStockProvider();
    // Tick 1: only parent eligible to fill at 95
    provider.setQuote('AAPL', { price: 95 });
    let outcomes = await sweepOpenOrders(db, provider);
    expect(outcomes.filter((o) => o.kind === 'filled')).toHaveLength(1);
    const [parentRow] = await db.select().from(schema.trades).where(eq(schema.trades.id, parent.id));
    expect(parentRow?.status).toBe('executed');
    let [tpRow] = await db.select().from(schema.trades).where(eq(schema.trades.id, tp.id));
    expect(tpRow?.status).toBe('working');

    // Tick 2: price spikes to 121 → TP fills, SL cancels via OCO
    provider.setQuote('AAPL', { price: 121 });
    outcomes = await sweepOpenOrders(db, provider);
    const filled = outcomes.filter((o) => o.kind === 'filled');
    expect(filled).toHaveLength(1);
    [tpRow] = await db.select().from(schema.trades).where(eq(schema.trades.id, tp.id));
    expect(tpRow?.status).toBe('executed');
    const [slRow] = await db.select().from(schema.trades).where(eq(schema.trades.id, sl.id));
    expect(slRow?.status).toBe('cancelled');
    expect(slRow?.cancelReason).toBe('OCO_SIBLING_FILLED');
  });

  it('long bracket round-trip leaves the position flat (no leaked shares)', async () => {
    const { db, gamePlayerId } = env;
    const orders = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'BRKT',
      direction: 'buy',
      quantity: 10,
      orderType: 'bracket',
      timeInForce: 'day',
      limitPrice: 100,
      takeProfitPrice: 120,
      stopLossPrice: 90,
    });
    const parent = orders.find((o) => o.bracketRole === 'entry')!;
    const tp = orders.find((o) => o.bracketRole === 'take_profit')!;

    const provider = new MockStockProvider();
    // Entry buy fills at 95 → player now holds 10 shares.
    provider.setQuote('BRKT', { price: 95 });
    await sweepOpenOrders(db, provider);
    const [parentRow] = await db.select().from(schema.trades).where(eq(schema.trades.id, parent.id));
    expect(parentRow?.status).toBe('executed');
    expect(await getSymbolQty(db, gamePlayerId, 'BRKT')).toBe(10);

    // TP sell fills at 121 → position must return to flat (0 shares).
    provider.setQuote('BRKT', { price: 121 });
    await sweepOpenOrders(db, provider);
    const [tpRow] = await db.select().from(schema.trades).where(eq(schema.trades.id, tp.id));
    expect(tpRow?.status).toBe('executed');

    // Regression: before the fix, the TP child sell credited the sale proceeds
    // but never decremented the holding (it was never reserved at placement),
    // leaving 10 phantom shares that inflated portfolio value.
    expect(await getSymbolQty(db, gamePlayerId, 'BRKT')).toBe(0);
  });

  it('short bracket round-trip leaves the position flat (no leaked shares)', async () => {
    const { db, gamePlayerId } = env;
    await seedHolding(db, gamePlayerId, 'SHRT', 10, 100);
    const orders = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'SHRT',
      direction: 'sell',
      quantity: 10,
      orderType: 'bracket',
      timeInForce: 'day',
      limitPrice: 100,
      // Short bracket: TP (buy-to-cover) below entry, SL (buy-to-cover) above.
      takeProfitPrice: 80,
      stopLossPrice: 120,
    });
    const parent = orders.find((o) => o.bracketRole === 'entry')!;
    const tp = orders.find((o) => o.bracketRole === 'take_profit')!;

    // The sell entry reserves the shares at placement; they stay in the holding.
    expect(await getHolding(db, gamePlayerId, 'SHRT')).toMatchObject({ quantity: 10, reservedQuantity: 10 });

    const provider = new MockStockProvider();
    // Entry sell fills at 100 and closes the position.
    provider.setQuote('SHRT', { price: 100 });
    await sweepOpenOrders(db, provider);
    const [parentRow] = await db.select().from(schema.trades).where(eq(schema.trades.id, parent.id));
    expect(parentRow?.status).toBe('executed');
    expect(await getHolding(db, gamePlayerId, 'SHRT')).toBeUndefined();

    // TP buy-to-cover fills at 79 → buys back the 10 shares.
    provider.setQuote('SHRT', { price: 79 });
    await sweepOpenOrders(db, provider);
    const [tpRow] = await db.select().from(schema.trades).where(eq(schema.trades.id, tp.id));
    expect(tpRow?.status).toBe('executed');
    expect(await getSymbolQty(db, gamePlayerId, 'SHRT')).toBe(10);
  });

  it('cancelling a bracket parent before fill also cancels both children', async () => {
    const { db, gamePlayerId } = env;
    const orders = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 10,
      orderType: 'bracket',
      timeInForce: 'day',
      limitPrice: 100,
      takeProfitPrice: 120,
      stopLossPrice: 90,
    });
    const parent = orders.find((o) => o.bracketRole === 'entry')!;
    const result = await cancelOpenOrder(db, { gamePlayerId, tradeId: parent.id, reason: 'USER_CANCELLED' });
    expect(result.cancelledIds).toHaveLength(3);
    const rows = await db
      .select()
      .from(schema.trades)
      .where(eq(schema.trades.gamePlayerId, gamePlayerId));
    expect(rows.every((r) => r.status === 'cancelled')).toBe(true);
  });
});

describe('sweepOpenOrders — sells of reserved shares', () => {
  const stopSell = (db: Db, gamePlayerId: string, symbol: string, quantity: number) =>
    placeWorkingOrder(db, {
      gamePlayerId,
      symbol,
      direction: 'sell',
      quantity,
      orderType: 'stop',
      timeInForce: 'gtc',
      stopPrice: 40,
      referencePrice: 50,
    });

  it('a partial fill leaves the rest of the holding, with nothing reserved', async () => {
    const { db, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'PRTL', 10);
    await stopSell(db, gamePlayerId, 'PRTL', 4);
    const provider = new MockStockProvider();
    provider.setQuote('PRTL', { price: 39 });

    await sweepOpenOrders(db, provider);

    expect(await getHolding(db, gamePlayerId, 'PRTL')).toMatchObject({
      quantity: 6,
      reservedQuantity: 0,
      avgCostBasis: 50,
    });
    expect(await getCash(db, gamePlayerId)).toBe(10000 + 4 * 39);
  });

  it('a fill of the whole position closes it', async () => {
    const { db, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'FULL', 10);
    await stopSell(db, gamePlayerId, 'FULL', 10);
    const provider = new MockStockProvider();
    provider.setQuote('FULL', { price: 39 });

    await sweepOpenOrders(db, provider);

    expect(await getHolding(db, gamePlayerId, 'FULL')).toBeUndefined();
    expect(await getCash(db, gamePlayerId)).toBe(10000 + 10 * 39);
  });

  it('one of two orders filling leaves the other one reserved', async () => {
    const { db, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'TWOS', 10);
    await stopSell(db, gamePlayerId, 'TWOS', 4);
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'TWOS',
      direction: 'sell',
      quantity: 5,
      orderType: 'limit',
      timeInForce: 'gtc',
      limitPrice: 200,
    });
    const provider = new MockStockProvider();
    provider.setQuote('TWOS', { price: 39 });

    await sweepOpenOrders(db, provider);

    expect(await getHolding(db, gamePlayerId, 'TWOS')).toMatchObject({ quantity: 6, reservedQuantity: 5 });
    expect(await availableShares(db, gamePlayerId, 'TWOS')).toBe(1);
  });

  it('a bracket take-profit leg cannot sell shares another order holds', async () => {
    const { db, gamePlayerId } = await seed();
    const orders = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'LEGS',
      direction: 'buy',
      quantity: 10,
      orderType: 'bracket',
      timeInForce: 'gtc',
      limitPrice: 100,
      takeProfitPrice: 120,
      stopLossPrice: 90,
    });
    const tp = orders.find((o) => o.bracketRole === 'take_profit')!;
    const provider = new MockStockProvider();
    provider.setQuote('LEGS', { price: 100 });
    await sweepOpenOrders(db, provider);
    // The player commits the bracket's shares to a separate limit sell.
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'LEGS',
      direction: 'sell',
      quantity: 10,
      orderType: 'limit',
      timeInForce: 'gtc',
      limitPrice: 500,
    });

    provider.setQuote('LEGS', { price: 121 });
    const outcomes = await sweepOpenOrders(db, provider);

    expect(outcomes).toContainEqual({
      kind: 'cancelled',
      stage: 'working',
      tradeId: tp.id,
      reason: 'INSUFFICIENT_SHARES_AT_FILL',
      gamePlayerId,
    });
    expect(await getHolding(db, gamePlayerId, 'LEGS')).toMatchObject({ quantity: 10, reservedQuantity: 10 });
  });

  it('reports an order whose holding is broken, and still fills the others', async () => {
    const broken = await seed();
    const fine = await seed();
    const db = broken.db;
    await seedHolding(db, broken.gamePlayerId, 'BRKF', 10);
    await seedHolding(db, fine.gamePlayerId, 'BRKF', 10);
    const [brokenOrder] = await stopSell(db, broken.gamePlayerId, 'BRKF', 10);
    await stopSell(db, fine.gamePlayerId, 'BRKF', 10);
    await db
      .update(schema.portfolios)
      .set({ reservedQuantity: 0 })
      .where(eq(schema.portfolios.gamePlayerId, broken.gamePlayerId));
    const provider = new MockStockProvider();
    provider.setQuote('BRKF', { price: 39 });

    const outcomes = await sweepOpenOrders(db, provider);

    const failed = outcomes.filter((o) => o.gamePlayerId === broken.gamePlayerId);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ kind: 'failed', tradeId: brokenOrder!.id });
    expect(failed[0]?.kind === 'failed' && failed[0].error).toBeInstanceOf(HoldingInvariantError);
    expect(outcomes.filter((o) => o.gamePlayerId === fine.gamePlayerId).map((o) => o.kind)).toEqual(['filled']);
    // Not sold, not cancelled, not repaired: left exactly as found.
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, brokenOrder!.id));
    expect(row?.status).toBe('working');
    expect(await getCash(db, broken.gamePlayerId)).toBe(10000);
    expect(await getHolding(db, broken.gamePlayerId, 'BRKF')).toMatchObject({ quantity: 10, reservedQuantity: 0 });
    corruptedOnPurpose();
  });
});

describe('expireDayOrders', () => {
  it('reports each order it cancelled with the reason stored on its row', async () => {
    const { db, gamePlayerId } = await seed();
    const orders = await placeWorkingOrder(db, {
      gamePlayerId, symbol: 'EXPB', direction: 'buy', quantity: 1, orderType: 'bracket',
      timeInForce: 'day', limitPrice: 100, takeProfitPrice: 120, stopLossPrice: 90,
      expiresAt: '2020-01-01T00:00:00.000Z',
    });

    const result = await expireDayOrders(db);

    const stored = await db
      .select({ tradeId: schema.trades.id, reason: schema.trades.cancelReason })
      .from(schema.trades)
      .where(inArray(schema.trades.id, orders.map((o) => o.id)));
    expect(new Set(stored.map((r) => r.reason))).toEqual(new Set(['TIF_EXPIRED', 'PARENT_CANCELLED']));
    expect(result.cancelled).toHaveLength(3);
    expect(result.cancelled).toEqual(
      expect.arrayContaining(stored.map((r) => ({ tradeId: r.tradeId, gamePlayerId, reason: r.reason }))),
    );
  });

  it('releases the shares of an expired sell', async () => {
    const { db, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'EXPS', 10);
    const [order] = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'EXPS',
      direction: 'sell',
      quantity: 10,
      orderType: 'limit',
      timeInForce: 'day',
      limitPrice: 110,
      expiresAt: '2020-01-01T00:00:00.000Z',
    });

    const result = await expireDayOrders(db);

    expect(result.cancelled.map((c) => c.tradeId)).toContain(order!.id);
    expect(result.failures).toEqual([]);
    expect(await getHolding(db, gamePlayerId, 'EXPS')).toMatchObject({
      quantity: 10,
      reservedQuantity: 0,
      avgCostBasis: 50,
    });
  });

  it('reports an order it cannot expire, and still expires the others', async () => {
    const broken = await seed();
    const fine = await seed();
    const db = broken.db;
    const expiredSell = (gamePlayerId: string) =>
      placeWorkingOrder(db, {
        gamePlayerId,
        symbol: 'EXPB',
        direction: 'sell',
        quantity: 10,
        orderType: 'limit',
        timeInForce: 'day',
        limitPrice: 110,
        expiresAt: '2020-01-01T00:00:00.000Z',
      });
    await seedHolding(db, broken.gamePlayerId, 'EXPB', 10);
    await seedHolding(db, fine.gamePlayerId, 'EXPB', 10);
    const [brokenOrder] = await expiredSell(broken.gamePlayerId);
    const [fineOrder] = await expiredSell(fine.gamePlayerId);
    await db
      .update(schema.portfolios)
      .set({ reservedQuantity: 0 })
      .where(eq(schema.portfolios.gamePlayerId, broken.gamePlayerId));

    const result = await expireDayOrders(db);

    expect(result.cancelled.map((c) => c.tradeId)).toContain(fineOrder!.id);
    expect(result.cancelled.map((c) => c.tradeId)).not.toContain(brokenOrder!.id);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ tradeId: brokenOrder!.id });
    expect(result.failures[0]?.error).toBeInstanceOf(HoldingInvariantError);
    corruptedOnPurpose();
  });

  it('cancels working rows whose expiresAt is in the past', async () => {
    const { db, gamePlayerId } = await seed();
    const [order] = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 5,
      orderType: 'limit',
      timeInForce: 'day',
      limitPrice: 100,
      expiresAt: '2020-01-01T00:00:00.000Z',
    });
    const result = await expireDayOrders(db);
    expect(result.cancelled.map((c) => c.tradeId)).toContain(order!.id);
    expect(await getCash(db, gamePlayerId)).toBe(10000);
  });

  it('refunds an expired order once, however many times expiry runs', async () => {
    const { db, gamePlayerId } = await seed();
    const [order] = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'EXP1',
      direction: 'buy',
      quantity: 5,
      orderType: 'limit',
      timeInForce: 'day',
      limitPrice: 100,
      expiresAt: '2020-01-01T00:00:00.000Z',
    });

    const first = await expireDayOrders(db);
    const second = await expireDayOrders(db);

    expect([...first.cancelled, ...second.cancelled].map((c) => c.tradeId)).toEqual([order!.id]);
    expect([...first.failures, ...second.failures]).toEqual([]);
    expect(await getCash(db, gamePlayerId)).toBe(10000);
  });

  it('leaves GTC orders alone (expiresAt is null)', async () => {
    const { db, gamePlayerId } = await seed();
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 5,
      orderType: 'limit',
      timeInForce: 'gtc',
      limitPrice: 100,
    });
    const result = await expireDayOrders(db);
    expect(result.cancelled.map((c) => c.tradeId)).toHaveLength(0);
  });
});

describe('getOpenOrderSymbols', () => {
  it('returns distinct symbols across all working/pending rows in active games', async () => {
    const { db, gamePlayerId } = await seed();
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'XGOS',
      direction: 'buy',
      quantity: 1,
      orderType: 'limit',
      timeInForce: 'day',
      limitPrice: 100,
    });
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'XGOS2',
      direction: 'buy',
      quantity: 1,
      orderType: 'limit',
      timeInForce: 'day',
      limitPrice: 100,
    });
    const symbols = await getOpenOrderSymbols(db);
    expect(symbols).toContain('XGOS');
    expect(symbols).toContain('XGOS2');
  });
});


describe('order lifecycle — place, sweep, cancel, expire', () => {
  it('one sweep settles pending orders before it fills working ones', async () => {
    const { db, gamePlayerId } = await seed();
    const [working] = await placeWorkingOrder(db, {
      gamePlayerId, symbol: 'LCA', direction: 'buy', quantity: 1,
      orderType: 'limit', timeInForce: 'gtc', limitPrice: 50,
    });
    const pending = await reservePendingTrade(db, {
      gamePlayerId, symbol: 'LCB', direction: 'buy', quantity: 1, reservedPrice: 100,
    });
    const provider = new MockStockProvider();
    provider.setQuote('LCA', { price: 45 });
    provider.setQuote('LCB', { price: 100 });

    const outcomes = await sweepOpenOrders(db, provider);

    expect(outcomes.map((o) => [o.kind, o.stage, o.tradeId])).toEqual([
      ['filled', 'pending', pending.id],
      ['filled', 'working', working!.id],
    ]);
    expect(await getCash(db, gamePlayerId)).toBe(10000 - 100 - 45);
  });

  it('filling a bracket leg cancels its sibling in the same fill, whoever fills it', async () => {
    const { db, gamePlayerId } = await seed();
    const [entry, tp, sl] = await placeWorkingOrder(db, {
      gamePlayerId, symbol: 'LCC', direction: 'buy', quantity: 5,
      orderType: 'bracket', timeInForce: 'gtc', limitPrice: 100, takeProfitPrice: 120, stopLossPrice: 80,
    });
    await fillOpenOrder(db, await tradeOf(db, entry!.id), 100);

    const result = await fillOpenOrder(db, await tradeOf(db, tp!.id), 120);

    expect(result.cancelledSiblingIds).toEqual([sl!.id]);
    expect(await tradeOf(db, sl!.id)).toMatchObject({ status: 'cancelled', cancelReason: 'OCO_SIBLING_FILLED' });
    expect(await getSymbolQty(db, gamePlayerId, 'LCC')).toBe(0);
  });

  // The stored status lags the clock until the tick sweeps it; the end date
  // alone must stop a fill (CodeQL fill-ignores-end-date).
  it('a sweep fills nothing in a game past its end date that is still marked active', async () => {
    const { db, gamePlayerId, gameId } = await seed();
    const pending = await reservePendingTrade(db, {
      gamePlayerId, symbol: 'LCJ', direction: 'buy', quantity: 1, reservedPrice: 100,
    });
    const [limit] = await placeWorkingOrder(db, {
      gamePlayerId, symbol: 'LCJ', direction: 'buy', quantity: 1,
      orderType: 'limit', timeInForce: 'gtc', limitPrice: 100,
    });
    await db.update(schema.games).set({ endDate: '2021-01-01T00:00:00.000Z' }).where(eq(schema.games.id, gameId));
    const provider = new MockStockProvider();
    provider.setQuote('LCJ', { price: 90 });

    expect(await sweepOpenOrders(db, provider)).toEqual([]);
    expect((await tradeOf(db, pending.id)).status).toBe('pending');
    expect((await tradeOf(db, limit!.id)).status).toBe('working');
  });

  it('a cancel refuses another player’s order', async () => {
    const owner = await seed();
    const other = await seed();
    const pending = await reservePendingTrade(owner.db, {
      gamePlayerId: owner.gamePlayerId, symbol: 'LCE', direction: 'buy', quantity: 1, reservedPrice: 100,
    });

    await expect(
      cancelOpenOrder(owner.db, { gamePlayerId: other.gamePlayerId, tradeId: pending.id, reason: 'USER_CANCELLED' }),
    ).rejects.toBeInstanceOf(OpenOrderNotFoundError);
    expect((await tradeOf(owner.db, pending.id)).status).toBe('pending');
  });

  it('expiry cancels an expired pending order like a working one', async () => {
    const { db, gamePlayerId } = await seed();
    const pending = await reservePendingTrade(db, {
      gamePlayerId, symbol: 'LCF', direction: 'buy', quantity: 2, reservedPrice: 100,
    });
    await db.update(schema.trades).set({ expiresAt: '2020-01-01T00:00:00.000Z' }).where(eq(schema.trades.id, pending.id));

    const result = await expireDayOrders(db);

    expect(result).toEqual({ cancelled: [{ tradeId: pending.id, gamePlayerId, reason: 'TIF_EXPIRED' }], failures: [] });
    expect(await tradeOf(db, pending.id)).toMatchObject({ status: 'cancelled', cancelReason: 'TIF_EXPIRED' });
    expect(await getCash(db, gamePlayerId)).toBe(10000);
  });

  it('cancelling every open order in a game releases what each holds and leaves other games alone', async () => {
    const { db, gamePlayerId, gameId } = await seed();
    const elsewhere = await seed();
    await seedHolding(db, gamePlayerId, 'LCG', 10);
    const buy = await reservePendingTrade(db, { gamePlayerId, symbol: 'LCG', direction: 'buy', quantity: 1, reservedPrice: 100 });
    const [sell] = await placeWorkingOrder(db, {
      gamePlayerId, symbol: 'LCG', direction: 'sell', quantity: 4,
      orderType: 'limit', timeInForce: 'gtc', limitPrice: 500,
    });
    const untouched = await reservePendingTrade(db, {
      gamePlayerId: elsewhere.gamePlayerId, symbol: 'LCG', direction: 'buy', quantity: 1, reservedPrice: 100,
    });

    const result = await cancelOpenOrdersInGame(db, gameId, 'admin_bulk_cancel');
    expect(result).toMatchObject({ cancelled: 2, considered: 2 });
    expect(result.orders).toEqual(
      expect.arrayContaining([
        { tradeId: buy.id, gamePlayerId, reason: 'admin_bulk_cancel' },
        { tradeId: sell!.id, gamePlayerId, reason: 'admin_bulk_cancel' },
      ]),
    );
    expect(result.orders).toHaveLength(2);

    expect(await getCash(db, gamePlayerId)).toBe(10000);
    expect(await getHolding(db, gamePlayerId, 'LCG')).toMatchObject({ quantity: 10, reservedQuantity: 0 });
    expect((await tradeOf(db, untouched.id)).status).toBe('pending');
  });

  it('the ended-game sweep cancels what an ended game still holds, a bounded batch at a time', async () => {
    const ended = await seed();
    const running = await seed();
    const db = ended.db;
    await seedHolding(db, ended.gamePlayerId, 'LCH', 10);
    const buy = await reservePendingTrade(db, {
      gamePlayerId: ended.gamePlayerId, symbol: 'LCH', direction: 'buy', quantity: 1, reservedPrice: 100,
    });
    const [sell] = await placeWorkingOrder(db, {
      gamePlayerId: ended.gamePlayerId, symbol: 'LCH', direction: 'sell', quantity: 4,
      orderType: 'limit', timeInForce: 'gtc', limitPrice: 500,
    });
    const untouched = await reservePendingTrade(db, {
      gamePlayerId: running.gamePlayerId, symbol: 'LCH', direction: 'buy', quantity: 1, reservedPrice: 100,
    });
    await db.update(schema.games).set({ status: 'ended' }).where(eq(schema.games.id, ended.gameId));

    const first = await cancelOpenOrdersInEndedGames(db, 1);
    const second = await cancelOpenOrdersInEndedGames(db, 1);
    const third = await cancelOpenOrdersInEndedGames(db, 1);

    expect([first, second].map((r) => r.cancelled.length)).toEqual([1, 1]);
    expect(new Set([...first.cancelled, ...second.cancelled].map((c) => c.tradeId))).toEqual(new Set([buy.id, sell!.id]));
    expect(third).toEqual({ cancelled: [], failures: [] });
    expect(await tradeOf(db, buy.id)).toMatchObject({ status: 'cancelled', cancelReason: 'GAME_ENDED' });
    expect(await tradeOf(db, sell!.id)).toMatchObject({ status: 'cancelled', cancelReason: 'GAME_ENDED' });
    expect(await getCash(db, ended.gamePlayerId)).toBe(10000);
    expect(await getHolding(db, ended.gamePlayerId, 'LCH')).toMatchObject({ quantity: 10, reservedQuantity: 0 });
    expect((await tradeOf(db, untouched.id)).status).toBe('pending');
  });

  it('cancelling every open order in a game carries on past one it cannot cancel, and reports it', async () => {
    const { db, gamePlayerId, gameId } = await seed();
    await seedHolding(db, gamePlayerId, 'LCJ', 10);
    const [brokenSell] = await placeWorkingOrder(db, {
      gamePlayerId, symbol: 'LCJ', direction: 'sell', quantity: 4,
      orderType: 'limit', timeInForce: 'gtc', limitPrice: 500,
    });
    const fineBuy = await reservePendingTrade(db, {
      gamePlayerId, symbol: 'LCL', direction: 'buy', quantity: 1, reservedPrice: 100,
    });
    await db
      .update(schema.portfolios)
      .set({ reservedQuantity: 0 })
      .where(and(eq(schema.portfolios.gamePlayerId, gamePlayerId), eq(schema.portfolios.symbol, 'LCJ')));

    const result = await cancelOpenOrdersInGame(db, gameId, 'admin_bulk_cancel');

    expect(result).toMatchObject({ cancelled: 1, considered: 2 });
    expect(result.orders).toEqual([{ tradeId: fineBuy.id, gamePlayerId, reason: 'admin_bulk_cancel' }]);
    expect(result.failures).toEqual([{ tradeId: brokenSell!.id, error: expect.any(HoldingInvariantError) }]);
    corruptedOnPurpose();
  });

  it('the ended-game sweep reaches every order over successive calls, however many fail for good', async () => {
    const { db, gamePlayerId, gameId } = await seed();
    await seedHolding(db, gamePlayerId, 'LCM', 10);
    const sell = () =>
      placeWorkingOrder(db, {
        gamePlayerId, symbol: 'LCM', direction: 'sell', quantity: 2,
        orderType: 'limit', timeInForce: 'gtc', limitPrice: 500,
      });
    const [first] = await sell();
    const [second] = await sell();
    const fine = await reservePendingTrade(db, {
      gamePlayerId, symbol: 'LCN', direction: 'buy', quantity: 1, reservedPrice: 100,
    });
    // Ids that sort the two broken sells first, in the order they were written.
    await db.update(schema.trades).set({ id: 'ended-sweep-a' }).where(eq(schema.trades.id, first!.id));
    await db.update(schema.trades).set({ id: 'ended-sweep-b' }).where(eq(schema.trades.id, second!.id));
    await db.update(schema.trades).set({ id: 'ended-sweep-c' }).where(eq(schema.trades.id, fine.id));
    await db
      .update(schema.portfolios)
      .set({ reservedQuantity: 0 })
      .where(and(eq(schema.portfolios.gamePlayerId, gamePlayerId), eq(schema.portfolios.symbol, 'LCM')));
    await db.update(schema.games).set({ status: 'ended' }).where(eq(schema.games.id, gameId));

    const cursor = new EndedGameCursor();
    const cancelled: string[] = [];
    for (let call = 0; call < 3; call++) {
      const result = await cancelOpenOrdersInEndedGames(db, 1, cursor);
      cancelled.push(...result.cancelled.map((c) => c.tradeId));
    }

    expect(cancelled).toEqual(['ended-sweep-c']);
    corruptedOnPurpose();
  });

  it('the ended-game sweep reports an order it cannot cancel and still cancels the others', async () => {
    const broken = await seed();
    const fine = await seed();
    const db = broken.db;
    await seedHolding(db, broken.gamePlayerId, 'LCI', 10);
    const [brokenSell] = await placeWorkingOrder(db, {
      gamePlayerId: broken.gamePlayerId, symbol: 'LCI', direction: 'sell', quantity: 4,
      orderType: 'limit', timeInForce: 'gtc', limitPrice: 500,
    });
    const fineBuy = await reservePendingTrade(db, {
      gamePlayerId: fine.gamePlayerId, symbol: 'LCI', direction: 'buy', quantity: 1, reservedPrice: 100,
    });
    await db.update(schema.portfolios).set({ reservedQuantity: 0 }).where(eq(schema.portfolios.gamePlayerId, broken.gamePlayerId));
    await db.update(schema.games).set({ status: 'ended' }).where(inArray(schema.games.id, [broken.gameId, fine.gameId]));

    const result = await cancelOpenOrdersInEndedGames(db);

    expect(result.cancelled.map((c) => c.tradeId)).toEqual([fineBuy.id]);
    expect(result.failures).toEqual([{ tradeId: brokenSell!.id, error: expect.any(HoldingInvariantError) }]);
    corruptedOnPurpose();
  });

  it('quotes through the batch path, keyed by the stored ticker even when the upstream spells it otherwise', async () => {
    const { db, gamePlayerId } = await seed();
    const [order] = await placeWorkingOrder(db, {
      gamePlayerId, symbol: 'LCK', direction: 'buy', quantity: 1,
      orderType: 'limit', timeInForce: 'gtc', limitPrice: 100,
    });
    const inner = new MockStockProvider();
    const single = vi.spyOn(inner, 'getQuote');
    const asked: string[][] = [];
    const quote = (symbol: string): StockQuote => ({
      symbol, price: 90, change: 0, changePercent: 0, fetchedAt: new Date().toISOString(),
    });
    Object.assign(inner, {
      getQuotes: async (symbols: string[]) => {
        asked.push(symbols);
        return new Map(symbols.map((s) => [s.toLowerCase(), quote(s.toLowerCase())]));
      },
    });
    const provider = new CachedProvider(db, inner, RuntimeConfig.fromEnvironment());

    const outcomes = await sweepOpenOrders(db, provider);

    expect(outcomes.map((o) => [o.kind, o.tradeId])).toEqual([['filled', order!.id]]);
    expect(asked).toEqual([['LCK']]);
    expect(single).not.toHaveBeenCalled();
  });

  it('a capped sweep quotes at most maxSymbols and reaches the rest on the next sweeps', async () => {
    const { db, gamePlayerId } = await seed();
    const ids = new Map<string, string>();
    for (const symbol of ['LCN', 'LCL', 'LCM']) {
      const [order] = await placeWorkingOrder(db, {
        gamePlayerId, symbol, direction: 'buy', quantity: 1,
        orderType: 'limit', timeInForce: 'gtc', limitPrice: 100,
      });
      ids.set(symbol, order!.id);
    }
    const provider = new MockStockProvider();
    for (const symbol of ids.keys()) provider.setQuote(symbol, { price: 90 });
    const quoted = vi.spyOn(provider, 'getQuote');
    const fanOut = { maxSymbols: 2, rotation: new SweepRotation() };

    const first = await sweepOpenOrders(db, provider, fanOut);
    const second = await sweepOpenOrders(db, provider, fanOut);

    expect(quoted.mock.calls.map((c) => c[0])).toEqual(['LCL', 'LCM', 'LCN']);
    expect(first.map((o) => o.tradeId)).toEqual([ids.get('LCL'), ids.get('LCM')]);
    expect(second.map((o) => o.tradeId)).toEqual([ids.get('LCN')]);
  });
});

describe('SweepRotation', () => {
  it('takes everything when it fits, and otherwise walks the sorted set from where it stopped', () => {
    const rotation = new SweepRotation();
    expect(rotation.take(['B', 'A'], 5)).toEqual(['B', 'A']);
    expect(rotation.take(['C', 'A', 'B', 'D'], 3)).toEqual(['A', 'B', 'C']);
    expect(rotation.take(['C', 'A', 'B', 'D'], 3)).toEqual(['D', 'A', 'B']);
    // A symbol that joined behind the cursor waits one lap, never forever.
    expect(rotation.take(['A', 'B', 'BB', 'C', 'D'], 3)).toEqual(['BB', 'C', 'D']);
    expect(rotation.take(['A', 'B', 'BB', 'C', 'D'], 3)).toEqual(['A', 'B', 'BB']);
  });
});
