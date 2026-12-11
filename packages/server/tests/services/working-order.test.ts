import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestDb } from '../helpers/app.js';
import { expectCashInvariant, expectReservationInvariant } from '../helpers/invariants.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import {
  placeWorkingOrder,
  cancelWorkingOrder,
  evaluateTriggers,
  expireDayOrders,
  availableCash,
  availableShares,
  listWorkingOrders,
  getOpenOrderSymbols,
  WorkingOrderNotFoundError,
} from '../../src/services/working-order.js';
import { TradeError } from '../../src/providers/index.js';
import { HoldingInvariantError } from '../../src/services/holdings.js';
import { schema } from '../../src/db/index.js';

type Db = Awaited<ReturnType<typeof createTestDb>>;

// Whatever a test does to its orders, each holding must end up reserving
// exactly what its open sells ask for.
let seeded: { db: Db; gamePlayerIds: string[] } | null = null;
afterEach(async () => {
  const checked = seeded;
  // Reset first: a failed check must not carry this test's players into the next one.
  seeded = null;
  if (checked) {
    await expectReservationInvariant(checked.db, checked.gamePlayerIds);
    await expectCashInvariant(checked.db, checked.gamePlayerIds);
  }
});

async function seed(opts: { cash?: number } = {}): Promise<{ db: Db; gamePlayerId: string }> {
  const db = await createTestDb();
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
  seeded = { db, gamePlayerIds: [...(seeded?.gamePlayerIds ?? []), gp.id] };
  return { db, gamePlayerId: gp.id };
}

async function getHolding(db: Db, gamePlayerId: string, symbol: string) {
  const [h] = await db
    .select()
    .from(schema.portfolios)
    .where(and(eq(schema.portfolios.gamePlayerId, gamePlayerId), eq(schema.portfolios.symbol, symbol)));
  return h;
}

/**
 * For tests that break a holding on purpose: removes the player's orders so the
 * shared database's later ticks don't trip over them, and skips the invariant
 * check that the test set out to violate.
 */
async function discardCorruptPlayer(db: Db, gamePlayerId: string): Promise<void> {
  await db.delete(schema.trades).where(eq(schema.trades.gamePlayerId, gamePlayerId));
  if (seeded) seeded.gamePlayerIds = seeded.gamePlayerIds.filter((id) => id !== gamePlayerId);
}

async function seedHolding(db: Db, gamePlayerId: string, symbol: string, qty: number, basis = 50): Promise<void> {
  await db
    .insert(schema.portfolios)
    .values({ gamePlayerId, symbol, quantity: qty, avgCostBasis: basis });
}

async function getCash(db: Db, gamePlayerId: string): Promise<number> {
  const [p] = await db
    .select({ c: schema.gamePlayers.cashBalance })
    .from(schema.gamePlayers)
    .where(eq(schema.gamePlayers.id, gamePlayerId));
  return Number(p?.c ?? 0);
}

async function getQty(db: Db, gamePlayerId: string, _symbol: string): Promise<number> {
  const [h] = await db
    .select({ q: schema.portfolios.quantity })
    .from(schema.portfolios)
    .where(eq(schema.portfolios.gamePlayerId, gamePlayerId));
  return h?.q ?? 0;
}

async function getSymbolQty(db: Db, gamePlayerId: string, symbol: string): Promise<number> {
  const [h] = await db
    .select({ q: schema.portfolios.quantity })
    .from(schema.portfolios)
    .where(
      and(
        eq(schema.portfolios.gamePlayerId, gamePlayerId),
        eq(schema.portfolios.symbol, symbol),
      ),
    );
  return h?.q ?? 0;
}

/**
 * `createTestDb()` uses libsql `cache=shared`, so rows from other tests in
 * the same worker persist. Filter outcomes by the test's own gamePlayerId to
 * avoid counting cross-test fills.
 */
function ownedBy(
  outcomes: Awaited<ReturnType<typeof import('../../src/services/working-order.js').evaluateTriggers>>,
  gamePlayerId: string,
) {
  return outcomes.filter((o) =>
    o.kind === 'filled'
      ? o.row.gamePlayerId === gamePlayerId
      : o.gamePlayerId === gamePlayerId,
  );
}

describe('placeWorkingOrder — validation', () => {
  it('rejects market orders (those go through executeTrade)', async () => {
    const { db, gamePlayerId } = await seed();
    await expect(
      placeWorkingOrder(db, {
        gamePlayerId,
        symbol: 'AAPL',
        direction: 'buy',
        quantity: 1,
        orderType: 'market',
        timeInForce: 'day',
      }),
    ).rejects.toBeInstanceOf(TradeError);
  });

  it('rejects limit without limitPrice', async () => {
    const { db, gamePlayerId } = await seed();
    await expect(
      placeWorkingOrder(db, {
        gamePlayerId,
        symbol: 'AAPL',
        direction: 'buy',
        quantity: 1,
        orderType: 'limit',
        timeInForce: 'day',
      }),
    ).rejects.toBeInstanceOf(TradeError);
  });

  it('rejects bracket buy where TP <= SL', async () => {
    const { db, gamePlayerId } = await seed();
    await expect(
      placeWorkingOrder(db, {
        gamePlayerId,
        symbol: 'AAPL',
        direction: 'buy',
        quantity: 1,
        orderType: 'bracket',
        timeInForce: 'day',
        takeProfitPrice: 100,
        stopLossPrice: 110,
        referencePrice: 105,
      }),
    ).rejects.toBeInstanceOf(TradeError);
  });

  it('rejects a bracket buy-entry when cash is insufficient', async () => {
    const { db, gamePlayerId } = await seed({ cash: 100 });
    await expect(
      placeWorkingOrder(db, {
        gamePlayerId,
        symbol: 'AAPL',
        direction: 'buy',
        quantity: 10,
        orderType: 'bracket',
        timeInForce: 'day',
        limitPrice: 100, // entry reservation 10 * 100 = 1000 > 100 cash
        takeProfitPrice: 120,
        stopLossPrice: 90,
      }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
  });

  it('rejects a bracket sell-entry when shares are insufficient', async () => {
    const { db, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'AAPL', 3);
    await expect(
      placeWorkingOrder(db, {
        gamePlayerId,
        symbol: 'AAPL',
        direction: 'sell',
        quantity: 10, // only 3 held
        orderType: 'bracket',
        timeInForce: 'day',
        limitPrice: 100,
        // Short bracket: TP (cover) below entry, SL (cover) above.
        takeProfitPrice: 80,
        stopLossPrice: 120,
      }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_SHARES' });
  });
});

describe('placeWorkingOrder — limit buy', () => {
  it('reserves cash and inserts a working row', async () => {
    const { db, gamePlayerId } = await seed();
    const [order] = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 5,
      orderType: 'limit',
      timeInForce: 'gtc',
      limitPrice: 100,
    });
    expect(order?.reservedCash).toBe(500);
    expect(order?.orderType).toBe('limit');
    expect(order?.timeInForce).toBe('gtc');
    expect(await getCash(db, gamePlayerId)).toBe(9500);
    const list = await listWorkingOrders(db, gamePlayerId);
    expect(list).toHaveLength(1);
  });

  it('rejects when cash is insufficient', async () => {
    const { db, gamePlayerId } = await seed({ cash: 100 });
    await expect(
      placeWorkingOrder(db, {
        gamePlayerId,
        symbol: 'AAPL',
        direction: 'buy',
        quantity: 5,
        orderType: 'limit',
        timeInForce: 'day',
        limitPrice: 100,
      }),
    ).rejects.toBeInstanceOf(TradeError);
  });
});

describe('placeWorkingOrder — limit sell', () => {
  it('reserves the shares and leaves them in the holding', async () => {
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
    expect(await getHolding(db, gamePlayerId, 'AAPL')).toMatchObject({
      quantity: 10,
      reservedQuantity: 4,
      avgCostBasis: 50,
    });
  });

  it('keeps the holding when an order takes every share', async () => {
    const { db, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'AAPL', 10);
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'sell',
      quantity: 10,
      orderType: 'stop',
      timeInForce: 'gtc',
      stopPrice: 40,
    });
    expect(await getHolding(db, gamePlayerId, 'AAPL')).toMatchObject({
      quantity: 10,
      reservedQuantity: 10,
      avgCostBasis: 50,
    });
  });

  it('refuses a second order for shares the first already holds', async () => {
    const { db, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'AAPL', 10);
    const sell = (quantity: number) =>
      placeWorkingOrder(db, {
        gamePlayerId,
        symbol: 'AAPL',
        direction: 'sell',
        quantity,
        orderType: 'limit',
        timeInForce: 'day',
        limitPrice: 110,
      });
    await sell(7);
    await expect(sell(4)).rejects.toMatchObject({ code: 'INSUFFICIENT_SHARES' });
    await sell(3);
    expect(await getHolding(db, gamePlayerId, 'AAPL')).toMatchObject({ quantity: 10, reservedQuantity: 10 });
  });

  it('rejects when shares are insufficient', async () => {
    const { db, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'AAPL', 3);
    await expect(
      placeWorkingOrder(db, {
        gamePlayerId,
        symbol: 'AAPL',
        direction: 'sell',
        quantity: 4,
        orderType: 'limit',
        timeInForce: 'day',
        limitPrice: 110,
      }),
    ).rejects.toBeInstanceOf(TradeError);
  });
});

describe('availableCash / availableShares', () => {
  it('availableCash reflects only the live cashBalance (reservations already deducted)', async () => {
    const { db, gamePlayerId } = await seed();
    expect(await availableCash(db, gamePlayerId)).toBe(10000);
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 5,
      orderType: 'limit',
      timeInForce: 'day',
      limitPrice: 100,
    });
    expect(await availableCash(db, gamePlayerId)).toBe(9500);
  });

  it('availableShares is what the player owns minus what open sells hold', async () => {
    const { db, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'AAPL', 10);
    expect(await availableShares(db, gamePlayerId, 'AAPL')).toBe(10);
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'sell',
      quantity: 3,
      orderType: 'limit',
      timeInForce: 'day',
      limitPrice: 110,
    });
    expect(await availableShares(db, gamePlayerId, 'AAPL')).toBe(7);
    expect(await getQty(db, gamePlayerId, 'AAPL')).toBe(10);
  });
});

describe('cancelWorkingOrder', () => {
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
    await cancelWorkingOrder(db, gamePlayerId, order!.id);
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
    await cancelWorkingOrder(db, gamePlayerId, order!.id);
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
    });

    await cancelWorkingOrder(db, gamePlayerId, order!.id);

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

    await expect(cancelWorkingOrder(db, gamePlayerId, order!.id)).rejects.toBeInstanceOf(HoldingInvariantError);

    // Nothing was repaired or clamped: the order is still open, the holding as it was.
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, order!.id));
    expect(row?.status).toBe('working');
    expect(await getHolding(db, gamePlayerId, 'BRKN')).toMatchObject({ quantity: 10, reservedQuantity: 0 });
    await discardCorruptPlayer(db, gamePlayerId);
  });

  it('throws WorkingOrderNotFoundError for unknown id', async () => {
    const { db, gamePlayerId } = await seed();
    await expect(
      cancelWorkingOrder(db, gamePlayerId, 'nonexistent'),
    ).rejects.toBeInstanceOf(WorkingOrderNotFoundError);
  });
});

describe('evaluateTriggers — limit', () => {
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

    const outcomes = await evaluateTriggers(db, provider);

    expect(ownedBy(outcomes, gamePlayerId).filter((o) => o.kind === 'filled')).toHaveLength(1);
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

    const outcomes = await evaluateTriggers(db, provider);
    expect(ownedBy(outcomes, gamePlayerId)).toHaveLength(0);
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

    const outcomes = await evaluateTriggers(db, provider);
    expect(ownedBy(outcomes, gamePlayerId).filter((o) => o.kind === 'filled')).toHaveLength(1);
    expect(await getCash(db, gamePlayerId)).toBe(10000 + 4 * 115);
  });
});

describe('evaluateTriggers — stop', () => {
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
    });
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 92 });

    const outcomes = await evaluateTriggers(db, provider);
    const filled = ownedBy(outcomes, gamePlayerId).filter(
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
    });
    expect(await getCash(db, gamePlayerId)).toBe(100);
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 200 }); // gap-up: needs 1000, only have 100+500=600

    const outcomes = await evaluateTriggers(db, provider);
    expect(ownedBy(outcomes, gamePlayerId).some((o) => o.kind === 'cancelled')).toBe(true);
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, order!.id));
    expect(row?.status).toBe('cancelled');
    expect(row?.cancelReason).toBe('INSUFFICIENT_FUNDS_AT_FILL');
    // Reservation was refunded
    expect(await getCash(db, gamePlayerId)).toBe(600);
  });
});

describe('evaluateTriggers — stop_limit', () => {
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
      limitPrice: 95,
    });
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 99 }); // stop crossed but no fill since 99 < 95-limit-for-sell

    const outcomes = await evaluateTriggers(db, provider);
    expect(ownedBy(outcomes, gamePlayerId).some((o) => o.kind === 'triggered')).toBe(true);
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, order!.id));
    expect(row?.status).toBe('working');
    expect(row?.stopTriggeredAt).not.toBeNull();

    // Next tick: price recovers above limit → fills
    provider.setQuote('AAPL', { price: 96 });
    const o2 = await evaluateTriggers(db, provider);
    expect(ownedBy(o2, gamePlayerId).filter((o) => o.kind === 'filled')).toHaveLength(1);
  });
});

describe('evaluateTriggers — bracket', () => {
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
    let outcomes = await evaluateTriggers(db, provider);
    expect(ownedBy(outcomes, gamePlayerId).filter((o) => o.kind === 'filled')).toHaveLength(1);
    const [parentRow] = await db.select().from(schema.trades).where(eq(schema.trades.id, parent.id));
    expect(parentRow?.status).toBe('executed');
    let [tpRow] = await db.select().from(schema.trades).where(eq(schema.trades.id, tp.id));
    expect(tpRow?.status).toBe('working');

    // Tick 2: price spikes to 121 → TP fills, SL cancels via OCO
    provider.setQuote('AAPL', { price: 121 });
    outcomes = await evaluateTriggers(db, provider);
    const filled = ownedBy(outcomes, gamePlayerId).filter((o) => o.kind === 'filled');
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
    await evaluateTriggers(db, provider);
    const [parentRow] = await db.select().from(schema.trades).where(eq(schema.trades.id, parent.id));
    expect(parentRow?.status).toBe('executed');
    expect(await getSymbolQty(db, gamePlayerId, 'BRKT')).toBe(10);

    // TP sell fills at 121 → position must return to flat (0 shares).
    provider.setQuote('BRKT', { price: 121 });
    await evaluateTriggers(db, provider);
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
    await evaluateTriggers(db, provider);
    const [parentRow] = await db.select().from(schema.trades).where(eq(schema.trades.id, parent.id));
    expect(parentRow?.status).toBe('executed');
    expect(await getHolding(db, gamePlayerId, 'SHRT')).toBeUndefined();

    // TP buy-to-cover fills at 79 → buys back the 10 shares.
    provider.setQuote('SHRT', { price: 79 });
    await evaluateTriggers(db, provider);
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
    const result = await cancelWorkingOrder(db, gamePlayerId, parent.id);
    expect(result.cancelledIds).toHaveLength(3);
    const rows = await db
      .select()
      .from(schema.trades)
      .where(eq(schema.trades.gamePlayerId, gamePlayerId));
    expect(rows.every((r) => r.status === 'cancelled')).toBe(true);
  });
});

/**
 * Lets a competing writer commit between `placeWorkingOrder`'s preflight and its
 * transaction, so the guarded write inside the transaction is what refuses.
 */
function commitBeforeNextTransaction(db: Db, hook: () => Promise<void>): void {
  const original = db.transaction.bind(db) as Db['transaction'];
  vi.spyOn(db, 'transaction').mockImplementationOnce((async (...args: Parameters<Db['transaction']>) => {
    await hook();
    return original(...args);
  }) as Db['transaction']);
}

describe('placeWorkingOrder — bracket reservations', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const longBracket = (db: Db, gamePlayerId: string, symbol: string) =>
    placeWorkingOrder(db, {
      gamePlayerId,
      symbol,
      direction: 'buy',
      quantity: 10,
      orderType: 'bracket',
      timeInForce: 'gtc',
      limitPrice: 100,
      takeProfitPrice: 120,
      stopLossPrice: 90,
    });

  const shortBracket = (db: Db, gamePlayerId: string, symbol: string) =>
    placeWorkingOrder(db, {
      gamePlayerId,
      symbol,
      direction: 'sell',
      quantity: 10,
      orderType: 'bracket',
      timeInForce: 'gtc',
      limitPrice: 100,
      takeProfitPrice: 80,
      stopLossPrice: 120,
    });

  const rowsOf = (db: Db, gamePlayerId: string) =>
    db.select().from(schema.trades).where(eq(schema.trades.gamePlayerId, gamePlayerId));

  it('a long entry takes its cash; the legs take nothing; cancelling the parent gives it back', async () => {
    const { db, gamePlayerId } = await seed({ cash: 5000 });
    const orders = await longBracket(db, gamePlayerId, 'BRCS');

    expect(await getCash(db, gamePlayerId)).toBe(4000);
    const byRole = Object.fromEntries(orders.map((o) => [o.bracketRole, o]));
    expect(byRole.entry?.reservedCash).toBe(1000);
    expect(byRole.take_profit?.reservedCash).toBeNull();
    expect(byRole.stop_loss?.reservedCash).toBeNull();

    await cancelWorkingOrder(db, gamePlayerId, byRole.entry!.id);
    expect(await getCash(db, gamePlayerId)).toBe(5000);
    expect((await rowsOf(db, gamePlayerId)).every((r) => r.status === 'cancelled')).toBe(true);
  });

  it('cancelling a leg of a long bracket moves no cash', async () => {
    const { db, gamePlayerId } = await seed({ cash: 5000 });
    const orders = await longBracket(db, gamePlayerId, 'BRLG');
    const tp = orders.find((o) => o.bracketRole === 'take_profit')!;

    await cancelWorkingOrder(db, gamePlayerId, tp.id);
    expect(await getCash(db, gamePlayerId)).toBe(4000);
  });

  it('a short entry reserves its shares; cancelling the parent releases them', async () => {
    const { db, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'BRSH', 10, 100);
    const orders = await shortBracket(db, gamePlayerId, 'BRSH');

    expect(await getHolding(db, gamePlayerId, 'BRSH')).toMatchObject({ quantity: 10, reservedQuantity: 10 });
    expect(await getCash(db, gamePlayerId)).toBe(10000);

    await cancelWorkingOrder(db, gamePlayerId, orders.find((o) => o.bracketRole === 'entry')!.id);
    expect(await getHolding(db, gamePlayerId, 'BRSH')).toMatchObject({ quantity: 10, reservedQuantity: 0 });
  });

  it('a long entry that loses its cash inside the transaction leaves no rows behind', async () => {
    const { db, gamePlayerId } = await seed({ cash: 5000 });
    commitBeforeNextTransaction(db, async () => {
      await db.update(schema.gamePlayers).set({ cashBalance: 500 }).where(eq(schema.gamePlayers.id, gamePlayerId));
    });

    await expect(longBracket(db, gamePlayerId, 'BRFL')).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(await getCash(db, gamePlayerId)).toBe(500);
    expect(await rowsOf(db, gamePlayerId)).toEqual([]);
    // No trade explains the hook's balance, so the cash replay cannot hold for this player.
    await discardCorruptPlayer(db, gamePlayerId);
  });

  it('a short entry that loses its shares inside the transaction leaves no rows behind', async () => {
    const { db, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'BRFS', 10, 100);
    commitBeforeNextTransaction(db, async () => {
      await db
        .update(schema.portfolios)
        .set({ reservedQuantity: 5 })
        .where(and(eq(schema.portfolios.gamePlayerId, gamePlayerId), eq(schema.portfolios.symbol, 'BRFS')));
    });

    await expect(shortBracket(db, gamePlayerId, 'BRFS')).rejects.toMatchObject({ code: 'INSUFFICIENT_SHARES' });
    expect(await getHolding(db, gamePlayerId, 'BRFS')).toMatchObject({ quantity: 10, reservedQuantity: 5 });
    expect(await rowsOf(db, gamePlayerId)).toEqual([]);
    // The hook's reservation has no order behind it; put it back so the invariant check holds.
    await db
      .update(schema.portfolios)
      .set({ reservedQuantity: 0 })
      .where(and(eq(schema.portfolios.gamePlayerId, gamePlayerId), eq(schema.portfolios.symbol, 'BRFS')));
  });
});

describe('evaluateTriggers — sells of reserved shares', () => {
  const stopSell = (db: Db, gamePlayerId: string, symbol: string, quantity: number) =>
    placeWorkingOrder(db, {
      gamePlayerId,
      symbol,
      direction: 'sell',
      quantity,
      orderType: 'stop',
      timeInForce: 'gtc',
      stopPrice: 40,
    });

  it('a partial fill leaves the rest of the holding, with nothing reserved', async () => {
    const { db, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'PRTL', 10);
    await stopSell(db, gamePlayerId, 'PRTL', 4);
    const provider = new MockStockProvider();
    provider.setQuote('PRTL', { price: 39 });

    await evaluateTriggers(db, provider);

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

    await evaluateTriggers(db, provider);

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

    await evaluateTriggers(db, provider);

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
    await evaluateTriggers(db, provider);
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
    const outcomes = ownedBy(await evaluateTriggers(db, provider), gamePlayerId);

    expect(outcomes).toContainEqual({
      kind: 'cancelled',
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

    const outcomes = await evaluateTriggers(db, provider);

    const failed = ownedBy(outcomes, broken.gamePlayerId);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ kind: 'failed', tradeId: brokenOrder!.id });
    expect(failed[0]?.kind === 'failed' && failed[0].error).toBeInstanceOf(HoldingInvariantError);
    expect(ownedBy(outcomes, fine.gamePlayerId).map((o) => o.kind)).toEqual(['filled']);
    // Not sold, not cancelled, not repaired: left exactly as found.
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, brokenOrder!.id));
    expect(row?.status).toBe('working');
    expect(await getCash(db, broken.gamePlayerId)).toBe(10000);
    expect(await getHolding(db, broken.gamePlayerId, 'BRKF')).toMatchObject({ quantity: 10, reservedQuantity: 0 });
    await discardCorruptPlayer(db, broken.gamePlayerId);
  });
});

describe('expireDayOrders', () => {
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

    expect(result.cancelledIds).toContain(order!.id);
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

    expect(result.cancelledIds).toContain(fineOrder!.id);
    expect(result.cancelledIds).not.toContain(brokenOrder!.id);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ tradeId: brokenOrder!.id });
    expect(result.failures[0]?.error).toBeInstanceOf(HoldingInvariantError);
    await discardCorruptPlayer(db, broken.gamePlayerId);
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
    expect(result.cancelledIds).toContain(order!.id);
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
    expect(result.cancelledIds).toHaveLength(0);
  });
});

describe('getOpenOrderSymbols', () => {
  it('returns distinct symbols across all working/pending rows in active games', async () => {
    const { db, gamePlayerId } = await seed();
    // Use a symbol unique to this test so cross-test bleed doesn't pollute.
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
