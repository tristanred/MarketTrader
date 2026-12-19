import { eq } from 'drizzle-orm';
import { beforeAll, describe } from 'vitest';
import { schema, type Db } from '../../src/db/index.js';
import { creditCash, debitCash } from '../../src/services/cash.js';
import { openBenchDb } from '../helpers/db.js';
import { bench } from '../helpers/bench.js';
import { benchOptions } from '../helpers/options.js';
import { seedWorld } from '../helpers/seed.js';

class Rollback extends Error {}

// Vitest's bench runner calls only file-level hooks: a `beforeAll` inside a
// `describe` never runs, so every bench file seeds at the top level.
let db: Db;
let userId: string;
let gamePlayerId: string;

beforeAll(async () => {
  db = await openBenchDb();
  const world = await seedWorld(db, { name: 'client', players: 2 });
  const [player] = world.players;
  if (!player) throw new Error('no seeded player');
  userId = player.userId;
  gamePlayerId = player.gamePlayerId;
});

describe('database client', () => {
  async function readUser(reader: Pick<Db, 'select'>): Promise<void> {
    const [row] = await reader
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);
    if (!row) throw new Error('seeded user not found');
  }

  bench('read one row by primary key', () => readUser(db), benchOptions());

  bench(
    'write one row outside a transaction',
    async () => {
      const written = await db
        .update(schema.gamePlayers)
        .set({ lastSeenUnlockAt: new Date().toISOString() })
        .where(eq(schema.gamePlayers.id, gamePlayerId))
        .returning({ id: schema.gamePlayers.id });
      if (written.length !== 1) throw new Error('seeded seat not updated');
    },
    benchOptions(),
  );

  bench('transaction: one read', () => db.transaction((tx) => readUser(tx)), benchOptions());

  bench(
    'transaction: debit and credit (2 writes)',
    () =>
      db.transaction(async (tx) => {
        await debitCash(tx, gamePlayerId, 1);
        await creditCash(tx, gamePlayerId, 1);
      }),
    benchOptions(),
  );

  bench(
    'transaction: 10 writes',
    () =>
      db.transaction(async (tx) => {
        for (let i = 0; i < 5; i++) {
          await debitCash(tx, gamePlayerId, 1);
          await creditCash(tx, gamePlayerId, 1);
        }
      }),
    benchOptions(),
  );

  bench(
    'transaction: one write, rolled back',
    async () => {
      try {
        await db.transaction(async (tx) => {
          await debitCash(tx, gamePlayerId, 1);
          throw new Rollback();
        });
      } catch (err) {
        if (!(err instanceof Rollback)) throw err;
      }
    },
    benchOptions(),
  );
});
