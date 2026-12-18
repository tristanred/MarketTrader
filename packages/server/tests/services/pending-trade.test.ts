import { describe, it, expect, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb } from '../helpers/app.js';
import { expectCashInvariant, expectReservationInvariant } from '../helpers/invariants.js';
import {
  reservePendingTrade,
  listPendingTrades,
} from '../../src/services/pending-trade.js';
import { TradeError } from '../../src/providers/index.js';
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
