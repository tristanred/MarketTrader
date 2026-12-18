import { describe, it, expect, afterEach, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestDb } from '../helpers/app.js';
import { expectCashInvariant, expectReservationInvariant } from '../helpers/invariants.js';
import {
  placeWorkingOrder,
  availableCash,
  availableShares,
  listWorkingOrders,
} from '../../src/services/working-order.js';
import { cancelOpenOrder } from '../../src/services/order-lifecycle.js';
import { TradeError } from '../../src/providers/index.js';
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
      referencePrice: 50,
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

    await cancelOpenOrder(db, { gamePlayerId, tradeId: byRole.entry!.id, reason: 'USER_CANCELLED' });
    expect(await getCash(db, gamePlayerId)).toBe(5000);
    expect((await rowsOf(db, gamePlayerId)).every((r) => r.status === 'cancelled')).toBe(true);
  });

  it('cancelling a leg of a long bracket moves no cash', async () => {
    const { db, gamePlayerId } = await seed({ cash: 5000 });
    const orders = await longBracket(db, gamePlayerId, 'BRLG');
    const tp = orders.find((o) => o.bracketRole === 'take_profit')!;

    await cancelOpenOrder(db, { gamePlayerId, tradeId: tp.id, reason: 'USER_CANCELLED' });
    expect(await getCash(db, gamePlayerId)).toBe(4000);
  });

  it('a short entry reserves its shares; cancelling the parent releases them', async () => {
    const { db, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'BRSH', 10, 100);
    const orders = await shortBracket(db, gamePlayerId, 'BRSH');

    expect(await getHolding(db, gamePlayerId, 'BRSH')).toMatchObject({ quantity: 10, reservedQuantity: 10 });
    expect(await getCash(db, gamePlayerId)).toBe(10000);

    await cancelOpenOrder(db, {
      gamePlayerId,
      tradeId: orders.find((o) => o.bracketRole === 'entry')!.id,
      reason: 'USER_CANCELLED',
    });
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
