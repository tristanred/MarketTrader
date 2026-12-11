import { describe, it, expect, afterEach } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestDb } from '../helpers/app.js';
import { expectReservationInvariant } from '../helpers/invariants.js';
import {
  placeWorkingOrder,
  availableCash,
  availableShares,
  listWorkingOrders,
} from '../../src/services/working-order.js';
import { TradeError } from '../../src/providers/index.js';
import { schema } from '../../src/db/index.js';

type Db = Awaited<ReturnType<typeof createTestDb>>;

// Whatever a test does to its orders, each holding must end up reserving
// exactly what its open sells ask for.
let seeded: { db: Db; gamePlayerIds: string[] } | null = null;
afterEach(async () => {
  if (seeded) await expectReservationInvariant(seeded.db, seeded.gamePlayerIds);
  seeded = null;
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
