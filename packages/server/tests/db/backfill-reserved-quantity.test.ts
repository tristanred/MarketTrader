import { describe, it, expect } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestDb } from '../helpers/app.js';
import { schema } from '../../src/db/index.js';
import {
  backfillReservedQuantity,
  BackfillReconciliationError,
  RESERVED_QUANTITY_MARKER_KEY,
} from '../../src/db/backfill-reserved-quantity.js';
import { findReservationDrift } from '../../src/services/order-reservation.js';

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

const T1 = '2026-11-01T14:30:00.000Z';
const T2 = '2026-11-02T14:30:00.000Z';
const T3 = '2026-11-03T14:30:00.000Z';
const T4 = '2026-11-04T14:30:00.000Z';

/**
 * The conversion reads every order and holding in the database, and
 * `createTestDb` hands every test in this file the same in-memory database, so
 * each test starts by emptying the tables it looks at.
 */
async function emptyDb(): Promise<TestDb> {
  const db = await createTestDb();
  await db.delete(schema.positionHighWater);
  await db.delete(schema.portfolios);
  await db.delete(schema.trades);
  await db.delete(schema.gamePlayers);
  await db.delete(schema.games);
  await db.delete(schema.systemSettings).where(eq(schema.systemSettings.key, RESERVED_QUANTITY_MARKER_KEY));
  return db;
}

async function seedPlayer(db: TestDb): Promise<string> {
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
      startingBalance: 100000,
      status: 'active',
      createdBy: user.id,
    })
    .returning({ id: schema.games.id });
  if (!game) throw new Error('seed game');
  const [gp] = await db
    .insert(schema.gamePlayers)
    .values({ gameId: game.id, userId: user.id, cashBalance: 100000 })
    .returning({ id: schema.gamePlayers.id });
  if (!gp) throw new Error('seed gp');
  return gp.id;
}

async function executed(
  db: TestDb,
  gamePlayerId: string,
  symbol: string,
  direction: 'buy' | 'sell',
  quantity: number,
  price: number,
  executedAt: string,
): Promise<void> {
  await db.insert(schema.trades).values({
    gamePlayerId,
    symbol,
    direction,
    quantity,
    price,
    status: 'executed',
    executedAt,
  });
}

type OpenOrder = Partial<typeof schema.trades.$inferInsert> & { quantity: number };

async function openOrder(db: TestDb, gamePlayerId: string, symbol: string, order: OpenOrder): Promise<string> {
  const [row] = await db
    .insert(schema.trades)
    .values({ gamePlayerId, symbol, direction: 'sell', status: 'working', orderType: 'stop', stopPrice: 1, ...order })
    .returning({ id: schema.trades.id });
  if (!row) throw new Error('seed order');
  return row.id;
}

/** A holdings row as the pre-conversion code left it: order-held shares already taken out. */
async function oldShapeHolding(
  db: TestDb,
  gamePlayerId: string,
  symbol: string,
  quantity: number,
  avgCostBasis: number,
  openedAt: string,
): Promise<void> {
  await db.insert(schema.portfolios).values({ gamePlayerId, symbol, quantity, avgCostBasis, openedAt });
}

async function marksAt(db: TestDb, gamePlayerId: string, symbol: string, openedAt: string): Promise<void> {
  await db
    .insert(schema.positionHighWater)
    .values({ gamePlayerId, symbol, openedAt, peakValue: 9999, peakPnlPct: 0.25, troughPnlPct: -0.1 });
}

async function holding(db: TestDb, gamePlayerId: string, symbol: string) {
  const [row] = await db
    .select()
    .from(schema.portfolios)
    .where(and(eq(schema.portfolios.gamePlayerId, gamePlayerId), eq(schema.portfolios.symbol, symbol)));
  return row;
}

async function marks(db: TestDb, gamePlayerId: string, symbol: string) {
  const [row] = await db
    .select()
    .from(schema.positionHighWater)
    .where(
      and(eq(schema.positionHighWater.gamePlayerId, gamePlayerId), eq(schema.positionHighWater.symbol, symbol)),
    );
  return row;
}

async function markerExists(db: TestDb): Promise<boolean> {
  const rows = await db
    .select({ key: schema.systemSettings.key })
    .from(schema.systemSettings)
    .where(eq(schema.systemSettings.key, RESERVED_QUANTITY_MARKER_KEY));
  return rows.length === 1;
}

describe('backfillReservedQuantity', () => {
  it('re-creates a holding an order had emptied, at its real cost and open date', async () => {
    const db = await emptyDb();
    const gp = await seedPlayer(db);
    await executed(db, gp, 'DELA', 'buy', 100, 80, T1);
    await executed(db, gp, 'DELA', 'buy', 50, 97.955, T2);
    await openOrder(db, gp, 'DELA', { quantity: 150, stopPrice: 70 });
    await marksAt(db, gp, 'DELA', T1);

    const report = await backfillReservedQuantity(db);

    expect(report.alreadyApplied).toBe(false);
    expect(report.positions).toEqual([
      {
        gamePlayerId: gp,
        symbol: 'DELA',
        quantity: 150,
        reservedQuantity: 150,
        avgCostBasis: expect.closeTo(85.985, 6),
        openedAt: T1,
        rowExisted: false,
      },
    ]);
    const row = await holding(db, gp, 'DELA');
    expect(row).toMatchObject({ quantity: 150, reservedQuantity: 150, openedAt: T1 });
    expect(row?.avgCostBasis).toBeCloseTo(85.985, 6);
    expect(await markerExists(db)).toBe(true);
    expect(await findReservationDrift(db)).toEqual([]);
  });

  it('keeps the marks of a position whose open date is unchanged', async () => {
    const db = await emptyDb();
    const gp = await seedPlayer(db);
    await executed(db, gp, 'KEEP', 'buy', 10, 50, T1);
    await openOrder(db, gp, 'KEEP', { quantity: 10 });
    await marksAt(db, gp, 'KEEP', T1);

    const report = await backfillReservedQuantity(db);

    expect(report.staleMarksRemoved).toBe(0);
    expect(await marks(db, gp, 'KEEP')).toMatchObject({
      openedAt: T1,
      peakValue: 9999,
      peakPnlPct: 0.25,
      troughPnlPct: -0.1,
    });
  });

  it('puts order-held shares back on a holding that kept some', async () => {
    const db = await emptyDb();
    const gp = await seedPlayer(db);
    await executed(db, gp, 'PART', 'buy', 10, 90, T1);
    await openOrder(db, gp, 'PART', { quantity: 4 });
    await oldShapeHolding(db, gp, 'PART', 6, 90, T1);

    const report = await backfillReservedQuantity(db);

    expect(report.positions[0]).toMatchObject({ quantity: 10, reservedQuantity: 4, rowExisted: true });
    expect(await holding(db, gp, 'PART')).toMatchObject({
      quantity: 10,
      reservedQuantity: 4,
      avgCostBasis: 90,
      openedAt: T1,
    });
  });

  it('merges shares bought after the order into the one position, and re-seeds its marks', async () => {
    const db = await emptyDb();
    const gp = await seedPlayer(db);
    await executed(db, gp, 'REBY', 'buy', 10, 90, T1);
    await openOrder(db, gp, 'REBY', { quantity: 10 });
    await executed(db, gp, 'REBY', 'buy', 5, 100, T3);
    // The old code saw the re-buy as a brand-new position.
    await oldShapeHolding(db, gp, 'REBY', 5, 100, T3);
    await marksAt(db, gp, 'REBY', T3);

    await backfillReservedQuantity(db);

    const avg = (10 * 90 + 5 * 100) / 15;
    const row = await holding(db, gp, 'REBY');
    expect(row).toMatchObject({ quantity: 15, reservedQuantity: 10, openedAt: T1 });
    expect(row?.avgCostBasis).toBeCloseTo(avg, 9);
    const m = await marks(db, gp, 'REBY');
    expect(m).toMatchObject({ openedAt: T1, peakPnlPct: 0, troughPnlPct: 0 });
    expect(m?.peakValue).toBeCloseTo(15 * avg, 6);
  });

  it('seeds marks for a rebuilt position that has none', async () => {
    const db = await emptyDb();
    const gp = await seedPlayer(db);
    // Stop on 6 of 10, then the other 4 sold at market: the old code saw a full
    // close and removed the marks.
    await executed(db, gp, 'NOMK', 'buy', 10, 20, T1);
    await openOrder(db, gp, 'NOMK', { quantity: 6 });
    await executed(db, gp, 'NOMK', 'sell', 4, 25, T2);

    await backfillReservedQuantity(db);

    expect(await holding(db, gp, 'NOMK')).toMatchObject({
      quantity: 6,
      reservedQuantity: 6,
      avgCostBasis: 20,
      openedAt: T1,
    });
    expect(await marks(db, gp, 'NOMK')).toMatchObject({ openedAt: T1, peakValue: 120, peakPnlPct: 0 });
  });

  it('dates a re-opened position from the buy that re-opened it', async () => {
    const db = await emptyDb();
    const gp = await seedPlayer(db);
    await executed(db, gp, 'REOP', 'buy', 5, 10, T1);
    await executed(db, gp, 'REOP', 'sell', 5, 12, T2);
    await executed(db, gp, 'REOP', 'buy', 8, 30, T3);
    await openOrder(db, gp, 'REOP', { quantity: 8 });

    await backfillReservedQuantity(db);

    expect(await holding(db, gp, 'REOP')).toMatchObject({
      quantity: 8,
      reservedQuantity: 8,
      avgCostBasis: 30,
      openedAt: T3,
    });
  });

  it('sums every open sell on a symbol, working and pending alike', async () => {
    const db = await emptyDb();
    const gp = await seedPlayer(db);
    await executed(db, gp, 'TWOO', 'buy', 10, 50, T1);
    await openOrder(db, gp, 'TWOO', { quantity: 3, orderType: 'limit', limitPrice: 60, stopPrice: null });
    await openOrder(db, gp, 'TWOO', { quantity: 4, status: 'pending', orderType: 'market', stopPrice: null, reservedPrice: 50 });
    await oldShapeHolding(db, gp, 'TWOO', 3, 50, T1);

    await backfillReservedQuantity(db);

    expect(await holding(db, gp, 'TWOO')).toMatchObject({ quantity: 10, reservedQuantity: 7 });
  });

  it("counts a short bracket's sell entry and ignores bracket take-profit and stop-loss legs", async () => {
    const db = await emptyDb();
    const gp = await seedPlayer(db);
    await executed(db, gp, 'SHRT', 'buy', 20, 10, T1);
    const entry = await openOrder(db, gp, 'SHRT', {
      quantity: 20,
      orderType: 'bracket',
      bracketRole: 'entry',
      limitPrice: 12,
      stopPrice: null,
    });
    await openOrder(db, gp, 'SHRT', {
      quantity: 20,
      direction: 'buy',
      orderType: 'limit',
      parentTradeId: entry,
      bracketRole: 'take_profit',
      limitPrice: 9,
      stopPrice: null,
    });

    // A filled long bracket: its legs hold nothing, the shares are in the row.
    await executed(db, gp, 'LONG', 'buy', 38, 200, T2);
    await oldShapeHolding(db, gp, 'LONG', 38, 200, T2);
    await openOrder(db, gp, 'LONG', { quantity: 38, orderType: 'limit', limitPrice: 250, stopPrice: null, parentTradeId: 'filled-entry', bracketRole: 'take_profit' });
    await openOrder(db, gp, 'LONG', { quantity: 38, stopPrice: 180, parentTradeId: 'filled-entry', bracketRole: 'stop_loss' });

    const report = await backfillReservedQuantity(db);

    expect(report.positions.map((p) => p.symbol)).toEqual(['SHRT']);
    expect(await holding(db, gp, 'SHRT')).toMatchObject({ quantity: 20, reservedQuantity: 20 });
    expect(await holding(db, gp, 'LONG')).toMatchObject({ quantity: 38, reservedQuantity: 0, avgCostBasis: 200 });
  });

  it('leaves holdings with no open sell untouched', async () => {
    const db = await emptyDb();
    const gp = await seedPlayer(db);
    // No trade history at all (an admin grant): not this conversion's business.
    await oldShapeHolding(db, gp, 'IDLE', 7, 33, T1);
    await openOrder(db, gp, 'IDLE', { quantity: 2, direction: 'buy', orderType: 'limit', limitPrice: 30, stopPrice: null });

    const report = await backfillReservedQuantity(db);

    expect(report.positions).toEqual([]);
    expect(await holding(db, gp, 'IDLE')).toMatchObject({ quantity: 7, reservedQuantity: 0, avgCostBasis: 33 });
  });

  it('deletes marks left behind by closed positions', async () => {
    const db = await emptyDb();
    const gp = await seedPlayer(db);
    await oldShapeHolding(db, gp, 'HELD', 1, 10, T1);
    await marksAt(db, gp, 'HELD', T1);
    await marksAt(db, gp, 'GONE', T1);

    const report = await backfillReservedQuantity(db);

    expect(report.staleMarksRemoved).toBe(1);
    expect(await marks(db, gp, 'GONE')).toBeUndefined();
    expect(await marks(db, gp, 'HELD')).toBeDefined();
  });

  it('writes nothing at all when one position does not reconcile', async () => {
    const db = await emptyDb();
    const gp = await seedPlayer(db);
    await executed(db, gp, 'GOOD', 'buy', 10, 50, T1);
    await openOrder(db, gp, 'GOOD', { quantity: 10 });
    await marksAt(db, gp, 'STAL', T1);
    // Ten shares in an order, but only eight were ever bought.
    await executed(db, gp, 'BADD', 'buy', 8, 50, T1);
    await openOrder(db, gp, 'BADD', { quantity: 10 });

    await expect(backfillReservedQuantity(db)).rejects.toBeInstanceOf(BackfillReconciliationError);

    expect(await db.select().from(schema.portfolios)).toEqual([]);
    expect(await marks(db, gp, 'STAL')).toBeDefined();
    expect(await markerExists(db)).toBe(false);
  });

  it('refuses a history that sells shares it never bought', async () => {
    const db = await emptyDb();
    const gp = await seedPlayer(db);
    await executed(db, gp, 'OVER', 'buy', 5, 10, T1);
    await executed(db, gp, 'OVER', 'sell', 9, 10, T2);
    await executed(db, gp, 'OVER', 'buy', 14, 10, T4);
    await openOrder(db, gp, 'OVER', { quantity: 10 });

    await expect(backfillReservedQuantity(db)).rejects.toThrow(/sold 9 when the executed trades before it leave 5/);
    expect(await markerExists(db)).toBe(false);
  });

  it('does nothing on a second run', async () => {
    const db = await emptyDb();
    const gp = await seedPlayer(db);
    await executed(db, gp, 'ONCE', 'buy', 10, 50, T1);
    await openOrder(db, gp, 'ONCE', { quantity: 10 });
    await backfillReservedQuantity(db);
    const after = await db.select().from(schema.portfolios);
    // A second pass that did run would count these ten shares twice.
    const second = await backfillReservedQuantity(db);

    expect(second).toEqual({ alreadyApplied: true, positions: [], staleMarksRemoved: 0 });
    expect(await db.select().from(schema.portfolios)).toEqual(after);
  });

  it('marks an empty database as converted', async () => {
    const db = await emptyDb();

    const report = await backfillReservedQuantity(db);

    expect(report).toEqual({ alreadyApplied: false, positions: [], staleMarksRemoved: 0 });
    expect(await markerExists(db)).toBe(true);
  });
});

describe('findReservationDrift', () => {
  it('is empty when every holding reserves what its open sells ask for', async () => {
    const db = await emptyDb();
    const gp = await seedPlayer(db);
    await db.insert(schema.portfolios).values({ gamePlayerId: gp, symbol: 'OKAY', quantity: 10, reservedQuantity: 4, avgCostBasis: 1 });
    await openOrder(db, gp, 'OKAY', { quantity: 4 });
    await db.insert(schema.portfolios).values({ gamePlayerId: gp, symbol: 'FREE', quantity: 3, avgCostBasis: 1 });

    expect(await findReservationDrift(db)).toEqual([]);
  });

  it('reports an open sell whose shares are not reserved, and a reservation no order explains', async () => {
    const db = await emptyDb();
    const gp = await seedPlayer(db);
    await openOrder(db, gp, 'NROW', { quantity: 5 });
    await db.insert(schema.portfolios).values({ gamePlayerId: gp, symbol: 'LEAK', quantity: 9, reservedQuantity: 2, avgCostBasis: 1 });
    await db.insert(schema.portfolios).values({ gamePlayerId: gp, symbol: 'SHRT', quantity: 9, reservedQuantity: 3, avgCostBasis: 1 });
    await openOrder(db, gp, 'SHRT', { quantity: 4 });

    const drift = await findReservationDrift(db);

    expect(drift).toHaveLength(3);
    expect(drift).toEqual(
      expect.arrayContaining([
        { gamePlayerId: gp, symbol: 'NROW', reservedQuantity: 0, openSellQuantity: 5 },
        { gamePlayerId: gp, symbol: 'LEAK', reservedQuantity: 2, openSellQuantity: 0 },
        { gamePlayerId: gp, symbol: 'SHRT', reservedQuantity: 3, openSellQuantity: 4 },
      ]),
    );
  });
});
