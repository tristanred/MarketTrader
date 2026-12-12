import { describe, it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb } from '../helpers/app.js';
import { schema } from '../../src/db/index.js';
import { TradeError } from '../../src/providers/index.js';
import { creditCash, debitCash, resetGameCash, setCashBalance, type CashTx } from '../../src/services/cash.js';

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

async function seedPlayers(cash: number[]): Promise<{ db: TestDb; gameId: string; ids: string[] }> {
  const db = await createTestDb();
  const [user] = await db
    .insert(schema.users)
    .values({ username: `cash_${Math.random().toString(36).slice(2, 10)}`, passwordHash: 'x' })
    .returning({ id: schema.users.id });
  const [game] = await db
    .insert(schema.games)
    .values({
      name: 'cash',
      startDate: '2020-01-01T00:00:00.000Z',
      endDate: '2099-01-01T00:00:00.000Z',
      startingBalance: 10000,
      status: 'active',
      createdBy: user!.id,
    })
    .returning({ id: schema.games.id });
  const ids: string[] = [];
  for (const balance of cash) {
    const [other] = await db
      .insert(schema.users)
      .values({ username: `cash_${Math.random().toString(36).slice(2, 10)}`, passwordHash: 'x' })
      .returning({ id: schema.users.id });
    const [gp] = await db
      .insert(schema.gamePlayers)
      .values({ gameId: game!.id, userId: other!.id, cashBalance: balance })
      .returning({ id: schema.gamePlayers.id });
    ids.push(gp!.id);
  }
  return { db, gameId: game!.id, ids };
}

async function cashOf(db: TestDb, gamePlayerId: string): Promise<number> {
  const [row] = await db
    .select({ c: schema.gamePlayers.cashBalance })
    .from(schema.gamePlayers)
    .where(eq(schema.gamePlayers.id, gamePlayerId));
  return Number(row?.c);
}

describe('debitCash', () => {
  it('takes the amount out, down to exactly zero', async () => {
    const { db, ids } = await seedPlayers([1000]);
    await db.transaction((tx) => debitCash(tx, ids[0]!, 1000));
    expect(await cashOf(db, ids[0]!)).toBe(0);
  });

  it('refuses more than the balance with the caller message, and writes nothing', async () => {
    const { db, ids } = await seedPlayers([1000]);
    const err = await db.transaction((tx) => debitCash(tx, ids[0]!, 1000.01, 'not enough')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TradeError);
    expect(err).toMatchObject({ code: 'INSUFFICIENT_FUNDS', message: 'not enough' });
    expect(await cashOf(db, ids[0]!)).toBe(1000);
  });

  it('reports a game player that does not exist as missing, not as short of cash', async () => {
    const { db } = await seedPlayers([]);
    const err = await db.transaction((tx) => debitCash(tx, 'missing', 1)).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(TradeError);
    expect(err).toMatchObject({ message: expect.stringMatching(/GamePlayer not found/) });
  });

  it('refuses a negative or non-finite amount (that would be a credit with no guard)', async () => {
    const { db, ids } = await seedPlayers([1000]);
    await expect(db.transaction((tx) => debitCash(tx, ids[0]!, -5))).rejects.toBeInstanceOf(RangeError);
    await expect(db.transaction((tx) => debitCash(tx, ids[0]!, Number.NaN))).rejects.toBeInstanceOf(RangeError);
    expect(await cashOf(db, ids[0]!)).toBe(1000);
  });
});

describe('creditCash', () => {
  it('adds the amount', async () => {
    const { db, ids } = await seedPlayers([1000]);
    await db.transaction((tx) => creditCash(tx, ids[0]!, 250.5));
    expect(await cashOf(db, ids[0]!)).toBe(1250.5);
  });

  it('throws for a game player that does not exist', async () => {
    const { db } = await seedPlayers([]);
    await expect(db.transaction((tx) => creditCash(tx, 'missing', 1))).rejects.toThrow(/GamePlayer not found/);
  });
});

describe('setCashBalance', () => {
  it('sets the balance and returns the one it replaced', async () => {
    const { db, ids } = await seedPlayers([1000]);
    expect(await db.transaction((tx) => setCashBalance(tx, ids[0]!, 42))).toBe(1000);
    expect(await cashOf(db, ids[0]!)).toBe(42);
  });

  it('returns null for a game player that does not exist', async () => {
    const { db } = await seedPlayers([]);
    expect(await db.transaction((tx) => setCashBalance(tx, 'missing', 42))).toBeNull();
  });

  it('returns null when the player is deleted between its read and its write', async () => {
    const { db, ids } = await seedPlayers([1000]);
    const result = await db.transaction((tx) => setCashBalance(deletedBeforeUpdate(tx, ids[0]!), ids[0]!, 42));
    expect(result).toBeNull();
  });
});

describe('resetGameCash', () => {
  it('restores every player of the game', async () => {
    const { db, gameId, ids } = await seedPlayers([1, 20000]);
    await db.transaction((tx) => resetGameCash(tx, gameId, 10000));
    expect(await cashOf(db, ids[0]!)).toBe(10000);
    expect(await cashOf(db, ids[1]!)).toBe(10000);
  });
});

/**
 * A handle whose `update(...).set(...).where(...).returning(...)` first deletes
 * the player: a concurrent delete committing between setCashBalance's read and
 * its write, which SQLite's single writer cannot interleave for real.
 */
function deletedBeforeUpdate(tx: CashTx, gamePlayerId: string): CashTx {
  return new Proxy(tx, {
    get(target, prop) {
      if (prop !== 'update') {
        const value: unknown = Reflect.get(target, prop);
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
      return (table: typeof schema.gamePlayers) => ({
        set: (values: Parameters<ReturnType<CashTx['update']>['set']>[0]) => ({
          where: (condition: Parameters<ReturnType<ReturnType<CashTx['update']>['set']>['where']>[0]) => ({
            returning: async (columns: { id: typeof schema.gamePlayers.id }) => {
              await target.delete(schema.gamePlayers).where(eq(schema.gamePlayers.id, gamePlayerId));
              return target.update(table).set(values).where(condition).returning(columns);
            },
          }),
        }),
      });
    },
  });
}
