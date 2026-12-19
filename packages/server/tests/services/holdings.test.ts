import { describe, it, expect } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestDb } from '../helpers/app.js';
import { schema } from '../../src/db/index.js';
import { TradeError } from '../../src/providers/index.js';
import {
  addShares,
  availableShares,
  HoldingInvariantError,
  releaseShares,
  reserveShares,
  removeAvailableShares,
  removeReservedShares,
  type HoldingsTx,
  type PositionRef,
} from '../../src/services/holdings.js';

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

const OPENED = '2026-11-01T14:30:00.000Z';

async function seedPosition(
  holding?: { quantity: number; reservedQuantity?: number; avgCostBasis?: number },
): Promise<{ db: TestDb; position: PositionRef }> {
  const db = await createTestDb();
  const [user] = await db
    .insert(schema.users)
    .values({ username: `hold_${Math.random().toString(36).slice(2, 10)}`, passwordHash: 'x' })
    .returning({ id: schema.users.id });
  if (!user) throw new Error('seed user');
  const [game] = await db
    .insert(schema.games)
    .values({
      name: 'holdings',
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
  const position = { gamePlayerId: gp.id, symbol: 'HOLD' };
  if (holding) {
    await db.insert(schema.portfolios).values({ ...position, avgCostBasis: 50, openedAt: OPENED, ...holding });
  }
  return { db, position };
}

async function rowOf(db: TestDb, position: PositionRef) {
  const [row] = await db
    .select({
      quantity: schema.portfolios.quantity,
      reservedQuantity: schema.portfolios.reservedQuantity,
      avgCostBasis: schema.portfolios.avgCostBasis,
      openedAt: schema.portfolios.openedAt,
    })
    .from(schema.portfolios)
    .where(and(eq(schema.portfolios.gamePlayerId, position.gamePlayerId), eq(schema.portfolios.symbol, position.symbol)));
  return row;
}

async function marksOf(db: TestDb, position: PositionRef) {
  const [row] = await db
    .select()
    .from(schema.positionHighWater)
    .where(
      and(
        eq(schema.positionHighWater.gamePlayerId, position.gamePlayerId),
        eq(schema.positionHighWater.symbol, position.symbol),
      ),
    );
  return row;
}

function inTx<T>(db: TestDb, fn: (tx: HoldingsTx) => Promise<T>): Promise<T> {
  return db.transaction(fn);
}

/** Gives the seeded position a marks row whose worst recorded P&L is `troughPnlPct`. */
async function seedMarks(db: TestDb, position: PositionRef, troughPnlPct: number): Promise<void> {
  await db
    .insert(schema.positionHighWater)
    .values({ ...position, openedAt: OPENED, peakValue: 500, peakPnlPct: 0, troughPnlPct });
}

describe('availableShares', () => {
  it('is what is owned minus what open sells hold', async () => {
    const { db, position } = await seedPosition({ quantity: 10, reservedQuantity: 4 });
    expect(await availableShares(db, position)).toBe(6);
  });

  it('is zero for a symbol the player does not hold', async () => {
    const { db, position } = await seedPosition();
    expect(await availableShares(db, position)).toBe(0);
  });
});

describe('reserveShares', () => {
  it('commits shares without moving them', async () => {
    const { db, position } = await seedPosition({ quantity: 10 });
    await inTx(db, (tx) => reserveShares(tx, position, 10));
    expect(await rowOf(db, position)).toEqual({ quantity: 10, reservedQuantity: 10, avgCostBasis: 50, openedAt: OPENED });
  });

  it('refuses more than is available, with the caller\'s message', async () => {
    const { db, position } = await seedPosition({ quantity: 10, reservedQuantity: 7 });
    const attempt = inTx(db, (tx) => reserveShares(tx, position, 4, 'Insufficient shares to reserve order'));
    await expect(attempt).rejects.toBeInstanceOf(TradeError);
    await expect(attempt).rejects.toMatchObject({
      code: 'INSUFFICIENT_SHARES',
      message: 'Insufficient shares to reserve order',
    });
    expect(await rowOf(db, position)).toMatchObject({ quantity: 10, reservedQuantity: 7 });
  });

  it('refuses a symbol the player does not hold', async () => {
    const { db, position } = await seedPosition();
    await expect(inTx(db, (tx) => reserveShares(tx, position, 1))).rejects.toMatchObject({
      code: 'INSUFFICIENT_SHARES',
    });
  });
});

describe('releaseShares', () => {
  it('makes reserved shares available again', async () => {
    const { db, position } = await seedPosition({ quantity: 10, reservedQuantity: 10 });
    await inTx(db, (tx) => releaseShares(tx, position, 4));
    expect(await rowOf(db, position)).toEqual({ quantity: 10, reservedQuantity: 6, avgCostBasis: 50, openedAt: OPENED });
  });

  it('throws rather than release more than is reserved', async () => {
    const { db, position } = await seedPosition({ quantity: 10, reservedQuantity: 3 });
    await expect(inTx(db, (tx) => releaseShares(tx, position, 4))).rejects.toBeInstanceOf(HoldingInvariantError);
    expect(await rowOf(db, position)).toMatchObject({ quantity: 10, reservedQuantity: 3 });
  });

  it('throws rather than create a holding that is not there', async () => {
    const { db, position } = await seedPosition();
    await expect(inTx(db, (tx) => releaseShares(tx, position, 4))).rejects.toBeInstanceOf(HoldingInvariantError);
    expect(await rowOf(db, position)).toBeUndefined();
  });
});

describe('removeReservedShares', () => {
  it('takes the shares out of both counts and reports what they cost', async () => {
    const { db, position } = await seedPosition({ quantity: 10, reservedQuantity: 6, avgCostBasis: 85.985 });
    const sold = await inTx(db, (tx) => removeReservedShares(tx, position, 4));
    expect(sold).toEqual({ avgCostBasis: 85.985, openedAt: OPENED, remainingQuantity: 6, troughPnlPct: null });
    expect(await rowOf(db, position)).toMatchObject({ quantity: 6, reservedQuantity: 2, avgCostBasis: 85.985 });
  });

  it('closes the position when the last share is sold', async () => {
    const { db, position } = await seedPosition({ quantity: 10, reservedQuantity: 10 });
    const sold = await inTx(db, (tx) => removeReservedShares(tx, position, 10));
    expect(sold).toEqual({ avgCostBasis: 50, openedAt: OPENED, remainingQuantity: 0, troughPnlPct: null });
    expect(await rowOf(db, position)).toBeUndefined();
  });

  it('takes the marks with the position it closes, and reports the trough they held', async () => {
    const { db, position } = await seedPosition({ quantity: 10, reservedQuantity: 10 });
    await seedMarks(db, position, -0.25);
    const sold = await inTx(db, (tx) => removeReservedShares(tx, position, 10));
    expect(sold.troughPnlPct).toBe(-0.25);
    expect(await marksOf(db, position)).toBeUndefined();
  });

  it('throws when the holding does not reserve the shares', async () => {
    const { db, position } = await seedPosition({ quantity: 10, reservedQuantity: 3 });
    await expect(inTx(db, (tx) => removeReservedShares(tx, position, 4))).rejects.toBeInstanceOf(HoldingInvariantError);
    expect(await rowOf(db, position)).toMatchObject({ quantity: 10, reservedQuantity: 3 });
  });
});

describe('removeAvailableShares', () => {
  it('sells shares no order holds and leaves the reservation alone', async () => {
    const { db, position } = await seedPosition({ quantity: 10, reservedQuantity: 6 });
    const sold = await inTx(db, (tx) => removeAvailableShares(tx, position, 4));
    expect(sold).toEqual({ avgCostBasis: 50, openedAt: OPENED, remainingQuantity: 6, troughPnlPct: null });
    expect(await rowOf(db, position)).toMatchObject({ quantity: 6, reservedQuantity: 6 });
  });

  it('refuses to dip into reserved shares', async () => {
    const { db, position } = await seedPosition({ quantity: 10, reservedQuantity: 6 });
    await expect(inTx(db, (tx) => removeAvailableShares(tx, position, 5))).rejects.toMatchObject({
      code: 'INSUFFICIENT_SHARES',
    });
    expect(await rowOf(db, position)).toMatchObject({ quantity: 10, reservedQuantity: 6 });
  });

  it('closes the position when the last share is sold', async () => {
    const { db, position } = await seedPosition({ quantity: 10 });
    const sold = await inTx(db, (tx) => removeAvailableShares(tx, position, 10));
    expect(sold.remainingQuantity).toBe(0);
    expect(await rowOf(db, position)).toBeUndefined();
  });

  it('reports the trough of a position it only reduces, and leaves its marks', async () => {
    const { db, position } = await seedPosition({ quantity: 10 });
    await seedMarks(db, position, -0.3);
    const sold = await inTx(db, (tx) => removeAvailableShares(tx, position, 4));
    expect(sold).toMatchObject({ remainingQuantity: 6, troughPnlPct: -0.3 });
    expect(await marksOf(db, position)).toMatchObject({ troughPnlPct: -0.3 });
  });

  it('takes the marks with the position it closes', async () => {
    const { db, position } = await seedPosition({ quantity: 10 });
    await seedMarks(db, position, -0.3);
    const sold = await inTx(db, (tx) => removeAvailableShares(tx, position, 10));
    expect(sold.troughPnlPct).toBe(-0.3);
    expect(await marksOf(db, position)).toBeUndefined();
  });

  it('keeps the marks when the transaction that closed the position rolls back', async () => {
    const { db, position } = await seedPosition({ quantity: 10 });
    await seedMarks(db, position, -0.3);
    await expect(
      inTx(db, async (tx) => {
        await removeAvailableShares(tx, position, 10);
        throw new Error('later step failed');
      }),
    ).rejects.toThrow('later step failed');
    expect(await rowOf(db, position)).toMatchObject({ quantity: 10 });
    expect(await marksOf(db, position)).toMatchObject({ troughPnlPct: -0.3 });
  });
});

describe('addShares', () => {
  it('opens a position with its cost, open date and marks', async () => {
    const { db, position } = await seedPosition();
    const result = await inTx(db, (tx) => addShares(tx, position, 10, 20, OPENED));
    expect(result).toEqual({ opened: true });
    expect(await rowOf(db, position)).toEqual({ quantity: 10, reservedQuantity: 0, avgCostBasis: 20, openedAt: OPENED });
    expect(await marksOf(db, position)).toMatchObject({ openedAt: OPENED, peakValue: 200, peakPnlPct: 0, troughPnlPct: 0 });
  });

  it('averages an add-on into the whole position, reserved shares included', async () => {
    const { db, position } = await seedPosition({ quantity: 10, reservedQuantity: 10, avgCostBasis: 90 });
    const result = await inTx(db, (tx) => addShares(tx, position, 5, 100, '2026-12-01T00:00:00.000Z'));
    expect(result).toEqual({ opened: false });
    const row = await rowOf(db, position);
    // One position: fifteen shares at the blended cost, still opened when it was.
    expect(row).toMatchObject({ quantity: 15, reservedQuantity: 10, openedAt: OPENED });
    expect(row?.avgCostBasis).toBeCloseTo((10 * 90 + 5 * 100) / 15, 9);
  });
});
