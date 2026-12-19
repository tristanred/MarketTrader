import { describe, it, expect, afterEach } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestDb } from '../helpers/app.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import { expectCashInvariant, expectReservationInvariant } from '../helpers/invariants.js';
import { computeLeaderboard } from '../../src/services/leaderboard.js';
import { loadPlayerPortfolio } from '../../src/services/portfolio.js';
import {
  placeWorkingOrder,
} from '../../src/services/working-order.js';
import { reservePendingTrade } from '../../src/services/pending-trade.js';
import { schema } from '../../src/db/index.js';
import { cancelOpenOrder, sweepOpenOrders } from '../../src/services/order-lifecycle.js';

type Db = Awaited<ReturnType<typeof createTestDb>>;

const START_CASH = 100000;
const provider = new MockStockProvider();

let seeded: { db: Db; gamePlayerIds: string[] } | null = null;
afterEach(async () => {
  const checked = seeded;
  seeded = null;
  if (checked) {
    await expectReservationInvariant(checked.db, checked.gamePlayerIds);
    await expectCashInvariant(checked.db, checked.gamePlayerIds);
  }
});

async function seed(): Promise<{ db: Db; gameId: string; gamePlayerId: string }> {
  const db = await createTestDb();
  const [user] = await db
    .insert(schema.users)
    .values({ username: `val_${Math.random().toString(36).slice(2, 10)}`, passwordHash: 'x' })
    .returning({ id: schema.users.id });
  if (!user) throw new Error('seed user');
  const [game] = await db
    .insert(schema.games)
    .values({
      name: 'valuation',
      startDate: '2020-01-01T00:00:00.000Z',
      endDate: '2099-01-01T00:00:00.000Z',
      startingBalance: START_CASH,
      status: 'active',
      createdBy: user.id,
    })
    .returning({ id: schema.games.id });
  if (!game) throw new Error('seed game');
  const [gp] = await db
    .insert(schema.gamePlayers)
    .values({ gameId: game.id, userId: user.id, cashBalance: START_CASH })
    .returning({ id: schema.gamePlayers.id });
  if (!gp) throw new Error('seed gp');
  seeded = { db, gamePlayerIds: [...(seeded?.gamePlayerIds ?? []), gp.id] };
  return { db, gameId: game.id, gamePlayerId: gp.id };
}

async function seedHolding(db: Db, gamePlayerId: string, symbol: string, qty: number): Promise<void> {
  await db.insert(schema.portfolios).values({ gamePlayerId, symbol, quantity: qty, avgCostBasis: 50 });
}

/** The holding as the portfolio endpoint lists it. */
async function listedHolding(db: Db, gamePlayerId: string, symbol: string) {
  const portfolio = await loadPlayerPortfolio(db, provider, gamePlayerId, await getCash(db, gamePlayerId));
  return portfolio.holdings.find((h) => h.symbol === symbol);
}

/**
 * Sets the price both valuation paths will see. `loadPlayerPortfolio` quotes
 * the provider, but `computeLeaderboard` reads only `stock_price_cache` and
 * skips a sell add-back that has no cache row — without the row a "must not
 * be counted" assertion on the leaderboard would pass for the wrong reason.
 */
async function setPrice(db: Db, symbol: string, price: number): Promise<void> {
  provider.setQuote(symbol, { price });
  await db
    .insert(schema.stockPriceCache)
    .values({ symbol, price, change: 0, changePercent: 0 })
    .onConflictDoUpdate({ target: schema.stockPriceCache.symbol, set: { price } });
}

async function getCash(db: Db, gamePlayerId: string): Promise<number> {
  const [p] = await db
    .select({ c: schema.gamePlayers.cashBalance })
    .from(schema.gamePlayers)
    .where(eq(schema.gamePlayers.id, gamePlayerId));
  return Number(p?.c ?? 0);
}

async function heldQty(db: Db, gamePlayerId: string, symbol: string): Promise<number> {
  const [h] = await db
    .select({ q: schema.portfolios.quantity })
    .from(schema.portfolios)
    .where(and(eq(schema.portfolios.gamePlayerId, gamePlayerId), eq(schema.portfolios.symbol, symbol)));
  return h?.q ?? 0;
}

async function valuations(
  db: Db,
  gameId: string,
  gamePlayerId: string,
): Promise<{ leaderboard: number; portfolio: number; reservedCash: number; cash: number }> {
  const entry = (await computeLeaderboard(db, gameId)).find((e) => e.gamePlayerId === gamePlayerId);
  if (!entry) throw new Error('player missing from leaderboard');
  const cash = await getCash(db, gamePlayerId);
  const portfolio = await loadPlayerPortfolio(db, provider, gamePlayerId, cash);
  return {
    leaderboard: entry.totalValue,
    portfolio: portfolio.totalValue,
    reservedCash: portfolio.reservedCash,
    cash,
  };
}

/** Places a 10-share long bracket (entry limit 100, TP 120, SL 90) and fills the entry at 95. */
async function fillLongBracket(db: Db, gamePlayerId: string, symbol: string) {
  await setPrice(db, symbol, 105);
  const orders = await placeWorkingOrder(db, {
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
  await setPrice(db, symbol, 95);
  await sweepOpenOrders(db, provider);
  return orders;
}

describe('portfolio value with open orders — bracket legs hold no shares', () => {
  it('long bracket, entry not filled: only the entry reservation counts', async () => {
    const { db, gameId, gamePlayerId } = await seed();
    await setPrice(db, 'VBUA', 105);
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'VBUA',
      direction: 'buy',
      quantity: 10,
      orderType: 'bracket',
      timeInForce: 'gtc',
      limitPrice: 100,
      takeProfitPrice: 120,
      stopLossPrice: 90,
    });

    const v = await valuations(db, gameId, gamePlayerId);
    expect(v.cash).toBe(START_CASH - 1000);
    expect(v.reservedCash).toBe(1000);
    expect(v.portfolio).toBe(START_CASH);
    expect(v.leaderboard).toBe(START_CASH);
  });

  it('long bracket, entry filled: the position is counted once', async () => {
    const { db, gameId, gamePlayerId } = await seed();
    await fillLongBracket(db, gamePlayerId, 'VBFA');
    expect(await heldQty(db, gamePlayerId, 'VBFA')).toBe(10);
    await setPrice(db, 'VBFA', 101);

    const v = await valuations(db, gameId, gamePlayerId);
    expect(v.reservedCash).toBe(0);
    expect(v.portfolio).toBe(v.cash + 10 * 101);
    expect(v.leaderboard).toBe(v.cash + 10 * 101);
  });

  it('long bracket with one leg cancelled: the surviving leg adds nothing', async () => {
    const { db, gameId, gamePlayerId } = await seed();
    const orders = await fillLongBracket(db, gamePlayerId, 'VBCA');
    const takeProfit = orders.find((o) => o.bracketRole === 'take_profit');
    if (!takeProfit) throw new Error('no take-profit leg');
    await cancelOpenOrder(db, { gamePlayerId, tradeId: takeProfit.id, reason: 'USER_CANCELLED' });
    await setPrice(db, 'VBCA', 101);

    const v = await valuations(db, gameId, gamePlayerId);
    expect(v.portfolio).toBe(v.cash + 10 * 101);
    expect(v.leaderboard).toBe(v.cash + 10 * 101);
  });

  it('long bracket on top of an existing holding: every share is counted once', async () => {
    const { db, gameId, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'VBHA', 5);
    await fillLongBracket(db, gamePlayerId, 'VBHA');
    expect(await heldQty(db, gamePlayerId, 'VBHA')).toBe(15);
    await setPrice(db, 'VBHA', 101);

    const v = await valuations(db, gameId, gamePlayerId);
    expect(v.portfolio).toBe(v.cash + 15 * 101);
    expect(v.leaderboard).toBe(v.cash + 15 * 101);
  });

  it('short bracket, entry filled: the buy legs add nothing', async () => {
    const { db, gameId, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'VSFA', 10);
    await setPrice(db, 'VSFA', 101);
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'VSFA',
      direction: 'sell',
      quantity: 10,
      orderType: 'bracket',
      timeInForce: 'gtc',
      limitPrice: 150,
      takeProfitPrice: 120,
      stopLossPrice: 180,
    });
    await setPrice(db, 'VSFA', 155);
    await sweepOpenOrders(db, provider);
    expect(await getCash(db, gamePlayerId)).toBe(START_CASH + 10 * 155);

    const v = await valuations(db, gameId, gamePlayerId);
    expect(v.reservedCash).toBe(0);
    expect(v.portfolio).toBe(v.cash);
    expect(v.leaderboard).toBe(v.cash);
  });
});

describe('portfolio value with open orders — shares an open sell holds are counted once, in the holding', () => {
  it('plain working sell of the whole holding', async () => {
    const { db, gameId, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'VPWA', 10);
    await setPrice(db, 'VPWA', 101);
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'VPWA',
      direction: 'sell',
      quantity: 10,
      orderType: 'limit',
      timeInForce: 'gtc',
      limitPrice: 150,
    });
    expect(await heldQty(db, gamePlayerId, 'VPWA')).toBe(10);

    const v = await valuations(db, gameId, gamePlayerId);
    expect(v.reservedCash).toBe(0);
    expect(v.portfolio).toBe(START_CASH + 10 * 101);
    expect(v.leaderboard).toBe(START_CASH + 10 * 101);
    expect(await listedHolding(db, gamePlayerId, 'VPWA')).toMatchObject({
      quantity: 10,
      reservedQuantity: 10,
      avgCostBasis: 50,
      marketValue: 10 * 101,
    });
  });

  it('pending (market-closed) sell', async () => {
    const { db, gameId, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'VPPA', 10);
    await setPrice(db, 'VPPA', 101);
    await reservePendingTrade(db, {
      gamePlayerId,
      symbol: 'VPPA',
      direction: 'sell',
      quantity: 10,
      reservedPrice: 100,
    });
    expect(await heldQty(db, gamePlayerId, 'VPPA')).toBe(10);

    const v = await valuations(db, gameId, gamePlayerId);
    expect(v.reservedCash).toBe(0);
    expect(v.portfolio).toBe(START_CASH + 10 * 101);
    expect(v.leaderboard).toBe(START_CASH + 10 * 101);
    expect(await listedHolding(db, gamePlayerId, 'VPPA')).toMatchObject({
      quantity: 10,
      reservedQuantity: 10,
      avgCostBasis: 50,
      marketValue: 10 * 101,
    });
  });

  it('short bracket, entry not filled: the entry reserves the shares', async () => {
    const { db, gameId, gamePlayerId } = await seed();
    await seedHolding(db, gamePlayerId, 'VSUA', 10);
    await setPrice(db, 'VSUA', 101);
    await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'VSUA',
      direction: 'sell',
      quantity: 10,
      orderType: 'bracket',
      timeInForce: 'gtc',
      limitPrice: 150,
      takeProfitPrice: 120,
      stopLossPrice: 180,
    });
    expect(await heldQty(db, gamePlayerId, 'VSUA')).toBe(10);

    const v = await valuations(db, gameId, gamePlayerId);
    expect(v.reservedCash).toBe(0);
    expect(v.portfolio).toBe(START_CASH + 10 * 101);
    expect(v.leaderboard).toBe(START_CASH + 10 * 101);
    expect(await listedHolding(db, gamePlayerId, 'VSUA')).toMatchObject({
      quantity: 10,
      reservedQuantity: 10,
      avgCostBasis: 50,
      marketValue: 10 * 101,
    });
  });
});
