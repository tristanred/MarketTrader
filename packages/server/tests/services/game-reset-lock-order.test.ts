import { describe, it, expect, beforeAll, vi } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { createTestDb } from '../helpers/app.js';
import { schema } from '../../src/db/index.js';
import type { Db } from '../../src/db/index.js';
import { EventBus } from '../../src/events/bus.js';
import { GameLifecycle } from '../../src/services/game-lifecycle.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import type { HoldingsTx } from '../../src/services/holdings.js';

/** What each of reset's writes found still standing when it ran. */
const seen: Array<{ step: 'cash' | 'holdings'; trades: number; holdings: number }> = [];
let players: string[] = [];

async function standing(tx: HoldingsTx): Promise<{ trades: number; holdings: number }> {
  const trades = await tx.select({ id: schema.trades.id }).from(schema.trades).where(inArray(schema.trades.gamePlayerId, players));
  const holdings = await tx
    .select({ id: schema.portfolios.id })
    .from(schema.portfolios)
    .where(inArray(schema.portfolios.gamePlayerId, players));
  return { trades: trades.length, holdings: holdings.length };
}

vi.mock('../../src/services/cash.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/cash.js')>();
  return {
    ...actual,
    resetGameCash: vi.fn(async (...args: Parameters<typeof actual.resetGameCash>) => {
      seen.push({ step: 'cash', ...(await standing(args[0])) });
      return actual.resetGameCash(...args);
    }),
  };
});

vi.mock('../../src/services/holdings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/holdings.js')>();
  return {
    ...actual,
    deleteHoldingsAlongWithOrders: vi.fn(async (...args: Parameters<typeof actual.deleteHoldingsAlongWithOrders>) => {
      seen.push({ step: 'holdings', ...(await standing(args[0])) });
      return actual.deleteHoldingsAlongWithOrders(...args);
    }),
  };
});

/**
 * Every order path locks the player's cash row, then the holding, then trade
 * rows. A reset that took them the other way round could deadlock against a
 * concurrent fill on Postgres, which SQLite cannot show, so the order is pinned
 * by what each step still finds.
 */
describe('GameLifecycle.reset — lock order', () => {
  let db: Db;

  beforeAll(async () => {
    db = (await createTestDb()) as unknown as Db;
  });

  it('writes the cash first, then the holdings, then the trades, with the usual result', async () => {
    const [owner] = await db.insert(schema.users).values({ username: 'reset-order', passwordHash: 'x' }).returning();
    const lc = new GameLifecycle({ db, bus: new EventBus(), config: RuntimeConfig.fromEnvironment({}) });
    const created = await lc.create(
      {
        name: 'reset order',
        startDate: '2026-01-01T00:00:00.000Z',
        endDate: '2099-01-01T00:00:00.000Z',
        startingBalance: 10_000,
        allowShortSelling: false,
        allowLimitOrders: true,
        allowStopOrders: false,
        allowBracketOrders: false,
        allowGTC: false,
        achievementsEnabled: false,
        visibility: 'public',
      },
      owner!.id,
    );
    if (created.kind !== 'created') throw new Error(created.kind);
    const [seat] = await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, created.game.id));
    players = [seat!.id];
    await db.update(schema.gamePlayers).set({ cashBalance: 1_234 }).where(eq(schema.gamePlayers.id, seat!.id));
    await db.insert(schema.portfolios).values({ gamePlayerId: seat!.id, symbol: 'AAPL', quantity: 5, avgCostBasis: 100 });
    await db.insert(schema.trades).values({
      gamePlayerId: seat!.id,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 5,
      price: 100,
      status: 'executed',
    });

    expect(await lc.reset(owner!.id, created.game.id, true)).toEqual({ kind: 'reset' });

    expect(seen).toEqual([
      { step: 'cash', trades: 1, holdings: 1 },
      { step: 'holdings', trades: 1, holdings: 1 },
    ]);
    expect(await standing(db as unknown as HoldingsTx)).toEqual({ trades: 0, holdings: 0 });
    const [after] = await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.id, seat!.id));
    expect(Number(after!.cashBalance)).toBe(10_000);
  });
});
