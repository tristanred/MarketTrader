import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { randomUUID } from 'crypto';
import { rm } from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import * as schema from '../../src/db/schema.sqlite.js';
import type { createTestDb } from './app.js';

const migrationsFolder = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../drizzle/sqlite');

/**
 * A migrated database that no other test can see, for tests that assert on
 * everything a whole-database pass (a worker sweep, an invariant check) did.
 * `createTestDb()` shares one in-memory database per file, and libsql has no
 * private in-memory form that survives a transaction, so this is a temp file.
 * Call `dispose` when the test ends.
 */
export async function createIsolatedTestDb(): Promise<{
  db: Awaited<ReturnType<typeof createTestDb>>;
  dispose: () => Promise<void>;
}> {
  const file = path.join(os.tmpdir(), `markettrader-test-${randomUUID()}.db`);
  const client = createClient({ url: `file:${file}` });
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder });
  await client.execute('PRAGMA foreign_keys = ON');
  return {
    db,
    dispose: async () => {
      client.close();
      await Promise.all(['', '-journal', '-wal', '-shm'].map((suffix) => rm(file + suffix, { force: true })));
    },
  };
}
