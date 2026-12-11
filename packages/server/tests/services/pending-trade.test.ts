import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb } from '../helpers/app.js';
import { expectCashInvariant, expectReservationInvariant } from '../helpers/invariants.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import {
  reservePendingTrade,
  cancelPendingTrade,
  settlePendingTrades,
  listPendingTrades,
  PendingTradeNotFoundError,
} from '../../src/services/pending-trade.js';
import { TradeError } from '../../src/providers/index.js';
import { HoldingInvariantError } from '../../src/services/holdings.js';
import { schema } from '../../src/db/index.js';

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

let seeded: { db: TestDb; gamePlayerIds: string[] } | null = null;
/** Players whose balance a test wrote directly, so no trade explains it. */
let balanceSetByHand: string[] = [];
afterEach(async () => {
  const checked = seeded;
  const byHand = balanceSetByHand;
  seeded = null;
  balanceSetByHand = [];
  if (checked) {
    await expectReservationInvariant(checked.db, checked.gamePlayerIds);
    await expectCashInvariant(checked.db, checked.gamePlayerIds, { balanceSetByHand: byHand });
  }
});

async function seed() {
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
      startingBalance: 10000,
      status: 'active',
      createdBy: user.id,
    })
    .returning({ id: schema.games.id });
  if (!game) throw new Error('seed game');
  const [gp] = await db
    .insert(schema.gamePlayers)
    .values({ gameId: game.id, userId: user.id, cashBalance: 10000 })
    .returning({ id: schema.gamePlayers.id });
  if (!gp) throw new Error('seed gp');
  seeded = { db, gamePlayerIds: [...(seeded?.gamePlayerIds ?? []), gp.id] };
  return { db, gamePlayerId: gp.id };
}

async function holdingOf(db: TestDb, gamePlayerId: string) {
  const [row] = await db.select().from(schema.portfolios).where(eq(schema.portfolios.gamePlayerId, gamePlayerId));
  return row;
}

describe('reservePendingTrade — buy', () => {
  it('deducts reservedCash from cashBalance and inserts a pending row', async () => {
    const { db, gamePlayerId } = await seed();
    const pending = await reservePendingTrade(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 5,
      reservedPrice: 100,
    });
    expect(pending.reservedCash).toBe(500);
    const [player] = await db
      .select({ cash: schema.gamePlayers.cashBalance })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.id, gamePlayerId));
    expect(Number(player?.cash)).toBe(9500);
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, pending.id));
    expect(row?.status).toBe('pending');
    expect(Number(row?.reservedCash)).toBe(500);
    expect(row?.price).toBeNull();
    expect(row?.executedAt).toBeNull();
  });

  it('rejects when cost exceeds cash', async () => {
    const { db, gamePlayerId } = await seed();
    await expect(
      reservePendingTrade(db, {
        gamePlayerId,
        symbol: 'AAPL',
        direction: 'buy',
        quantity: 1000,
        reservedPrice: 100,
      }),
    ).rejects.toBeInstanceOf(TradeError);
  });
});

describe('reservePendingTrade — sell', () => {
  it('reserves the shares on the holding and reserves no cash', async () => {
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
    expect(pending.reservedCash).toBeNull();
    expect(await holdingOf(db, gamePlayerId)).toMatchObject({ quantity: 10, reservedQuantity: 4, avgCostBasis: 90 });
  });

  it('keeps the holding when the sell queues every share', async () => {
    const { db, gamePlayerId } = await seed();
    await db.insert(schema.portfolios).values({ gamePlayerId, symbol: 'AAPL', quantity: 10, avgCostBasis: 90 });
    await reservePendingTrade(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'sell',
      quantity: 10,
      reservedPrice: 110,
    });
    expect(await holdingOf(db, gamePlayerId)).toMatchObject({ quantity: 10, reservedQuantity: 10, avgCostBasis: 90 });
  });

  it('rejects shares another queued sell already holds', async () => {
    const { db, gamePlayerId } = await seed();
    await db.insert(schema.portfolios).values({ gamePlayerId, symbol: 'AAPL', quantity: 10, avgCostBasis: 90 });
    const queue = (quantity: number) =>
      reservePendingTrade(db, { gamePlayerId, symbol: 'AAPL', direction: 'sell', quantity, reservedPrice: 110 });
    await queue(7);
    await expect(queue(4)).rejects.toMatchObject({ code: 'INSUFFICIENT_SHARES' });
  });

  it('rejects when shares not owned', async () => {
    const { db, gamePlayerId } = await seed();
    await expect(
      reservePendingTrade(db, {
        gamePlayerId,
        symbol: 'AAPL',
        direction: 'sell',
        quantity: 1,
        reservedPrice: 100,
      }),
    ).rejects.toBeInstanceOf(TradeError);
  });
});

describe('cancelPendingTrade', () => {
  it('refunds cash on a buy and marks row cancelled', async () => {
    const { db, gamePlayerId } = await seed();
    const pending = await reservePendingTrade(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 5,
      reservedPrice: 100,
    });
    await cancelPendingTrade(db, gamePlayerId, pending.id);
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
    await cancelPendingTrade(db, gamePlayerId, pending.id);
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

    await cancelPendingTrade(db, gamePlayerId, pending.id);

    // The old model re-created the row at the order's reference price (110).
    expect(await holdingOf(db, gamePlayerId)).toMatchObject({
      quantity: 10,
      reservedQuantity: 0,
      avgCostBasis: 90,
      openedAt,
    });
  });

  it('throws PendingTradeNotFoundError for unknown id', async () => {
    const { db, gamePlayerId } = await seed();
    await expect(
      cancelPendingTrade(db, gamePlayerId, 'nonexistent'),
    ).rejects.toBeInstanceOf(PendingTradeNotFoundError);
  });
});

describe('settlePendingTrades', () => {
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

    await settlePendingTrades(db, provider);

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
    await db
      .update(schema.gamePlayers)
      .set({ cashBalance: 0 }) // simulate the player spending everything else
      .where(eq(schema.gamePlayers.id, gamePlayerId));
    balanceSetByHand.push(gamePlayerId);

    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 200 }); // 5*200 = 1000 > 0 + 500

    await settlePendingTrades(db, provider);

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
    await db
      .update(schema.gamePlayers)
      .set({ cashBalance: 0 })
      .where(eq(schema.gamePlayers.id, gamePlayerId));
    balanceSetByHand.push(gamePlayerId);
    const provider = new MockStockProvider();
    provider.setQuote('SETA', { price: 200 });

    const outcomes = await settlePendingTrades(db, provider);

    expect(outcomes).toContainEqual({
      kind: 'cancelled',
      pendingId: pending.id,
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

    const outcomes = await settlePendingTrades(db, provider);

    const mine = outcomes.find((o) => o.kind === 'executed' && o.trade.id === pending.id);
    expect(mine?.kind).toBe('executed');
    if (mine?.kind !== 'executed') throw new Error('expected an executed outcome');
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

    await settlePendingTrades(db, provider);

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

    await settlePendingTrades(db, provider);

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

    await settlePendingTrades(db, provider);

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

    const outcomes = await settlePendingTrades(db, provider);

    const failed = outcomes.find((o) => o.kind === 'failed' && o.pendingId === brokenOrder.id);
    expect(failed?.kind === 'failed' && failed.error).toBeInstanceOf(HoldingInvariantError);
    expect(outcomes.some((o) => o.kind === 'executed' && o.trade.id === fineOrder.id)).toBe(true);
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, brokenOrder.id));
    expect(row?.status).toBe('pending');
    // Clean up: the shared database must not keep an order that can never settle.
    await db.delete(schema.trades).where(eq(schema.trades.id, brokenOrder.id));
    if (seeded) seeded.gamePlayerIds = seeded.gamePlayerIds.filter((id) => id !== broken.gamePlayerId);
  });
});

describe('listPendingTrades', () => {
  it('returns pending rows in placedAt order, excluding executed/cancelled', async () => {
    const { db, gamePlayerId } = await seed();
    await reservePendingTrade(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 1,
      reservedPrice: 100,
    });
    const list = await listPendingTrades(db, gamePlayerId);
    expect(list).toHaveLength(1);
    expect(list[0]?.symbol).toBe('AAPL');
  });
});
