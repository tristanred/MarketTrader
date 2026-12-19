import { describe, it, expect, beforeAll } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { createTestDb } from '../helpers/app.js';
import { schema } from '../../src/db/index.js';

type Db = Awaited<ReturnType<typeof createTestDb>>;

/**
 * The constraint is added by rebuilding the table on SQLite, so these run
 * against the migrated schema rather than trusting the generated SQL.
 */
describe('portfolios.reserved_quantity', () => {
  let db: Db;
  let gamePlayerId: string;

  beforeAll(async () => {
    db = await createTestDb();
    const [user] = await db
      .insert(schema.users)
      .values({ username: `rq_${Math.random().toString(36).slice(2, 10)}`, passwordHash: 'x' })
      .returning({ id: schema.users.id });
    const [game] = await db
      .insert(schema.games)
      .values({
        name: 'g',
        startDate: '2020-01-01T00:00:00.000Z',
        endDate: '2099-01-01T00:00:00.000Z',
        startingBalance: 10000,
        status: 'active',
        createdBy: user!.id,
      })
      .returning({ id: schema.games.id });
    const [gp] = await db
      .insert(schema.gamePlayers)
      .values({ gameId: game!.id, userId: user!.id, cashBalance: 10000 })
      .returning({ id: schema.gamePlayers.id });
    gamePlayerId = gp!.id;
  });

  it('defaults to 0 for a row that does not set it', async () => {
    const [row] = await db
      .insert(schema.portfolios)
      .values({ gamePlayerId, symbol: 'RQA', quantity: 10, avgCostBasis: 50 })
      .returning();
    expect(row!.reservedQuantity).toBe(0);
  });

  it('accepts a reservation up to the whole position', async () => {
    const [row] = await db
      .insert(schema.portfolios)
      .values({ gamePlayerId, symbol: 'RQB', quantity: 10, reservedQuantity: 10, avgCostBasis: 50 })
      .returning();
    expect(row!.reservedQuantity).toBe(10);
  });

  it('rejects a reservation larger than the position', async () => {
    await expect(
      db
        .insert(schema.portfolios)
        .values({ gamePlayerId, symbol: 'RQC', quantity: 10, reservedQuantity: 11, avgCostBasis: 50 }),
    ).rejects.toThrow();
  });

  it('rejects a negative reservation', async () => {
    await expect(
      db
        .insert(schema.portfolios)
        .values({ gamePlayerId, symbol: 'RQD', quantity: 10, reservedQuantity: -1, avgCostBasis: 50 }),
    ).rejects.toThrow();
  });

  it('rejects an update that takes owned shares below the reservation', async () => {
    const [row] = await db
      .insert(schema.portfolios)
      .values({ gamePlayerId, symbol: 'RQE', quantity: 10, reservedQuantity: 6, avgCostBasis: 50 })
      .returning({ id: schema.portfolios.id });

    await expect(
      db
        .update(schema.portfolios)
        .set({ quantity: sql`${schema.portfolios.quantity} - 5` })
        .where(eq(schema.portfolios.id, row!.id)),
    ).rejects.toThrow();

    const [after] = await db.select().from(schema.portfolios).where(eq(schema.portfolios.id, row!.id));
    expect(after!.quantity).toBe(10);
  });

  it('still deletes holdings with their player', async () => {
    const [user] = await db
      .insert(schema.users)
      .values({ username: `rq_${Math.random().toString(36).slice(2, 10)}`, passwordHash: 'x' })
      .returning({ id: schema.users.id });
    const [game] = await db
      .insert(schema.games)
      .values({
        name: 'g2',
        startDate: '2020-01-01T00:00:00.000Z',
        endDate: '2099-01-01T00:00:00.000Z',
        startingBalance: 10000,
        status: 'active',
        createdBy: user!.id,
      })
      .returning({ id: schema.games.id });
    const [gp] = await db
      .insert(schema.gamePlayers)
      .values({ gameId: game!.id, userId: user!.id, cashBalance: 10000 })
      .returning({ id: schema.gamePlayers.id });
    await db.insert(schema.portfolios).values({ gamePlayerId: gp!.id, symbol: 'RQF', quantity: 1, avgCostBasis: 1 });

    await db.delete(schema.gamePlayers).where(eq(schema.gamePlayers.id, gp!.id));

    const rows = await db.select().from(schema.portfolios).where(eq(schema.portfolios.gamePlayerId, gp!.id));
    expect(rows).toHaveLength(0);
  });
});
