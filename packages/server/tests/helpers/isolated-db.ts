import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { randomUUID } from 'crypto';
import { readdir, rm, stat } from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import * as schema from '../../src/db/schema.sqlite.js';
import type { createTestDb } from './app.js';

const migrationsFolder = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../drizzle/sqlite');

const FILE_PREFIX = 'markettrader-test-';
// Long enough that no run still in progress owns the file.
const STALE_AFTER_MS = 60 * 60 * 1000;

/**
 * Deletes a file unless the system refuses because it is still open.
 *
 * libsql never closes the connection a transaction ran on: `transaction()`
 * detaches it from the client, and neither `commit()` nor `client.close()`
 * reaches it again, so it stays open until it is garbage collected. Linux and
 * macOS delete an open file anyway. Windows answers EBUSY (EPERM for some
 * handles), and such a file is left for {@link removeStaleDatabases}.
 */
async function removeUnlessLocked(file: string): Promise<void> {
  try {
    await rm(file, { force: true });
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? err.code : undefined;
    if (code !== 'EBUSY' && code !== 'EPERM') throw err;
  }
}

/** Deletes the databases an earlier run had to leave behind, once its process has let go of them. */
async function removeStaleDatabases(): Promise<void> {
  const dir = os.tmpdir();
  const cutoff = Date.now() - STALE_AFTER_MS;
  const names = (await readdir(dir)).filter((name) => name.startsWith(FILE_PREFIX));
  await Promise.all(
    names.map(async (name) => {
      const file = path.join(dir, name);
      // Another run may delete the same file first; a file that is gone needs nothing.
      const info = await stat(file).catch(() => null);
      if (info && info.mtimeMs < cutoff) await removeUnlessLocked(file);
    }),
  );
}

let staleDatabasesRemoved: Promise<void> | null = null;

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
  staleDatabasesRemoved ??= removeStaleDatabases();
  await staleDatabasesRemoved;

  const file = path.join(os.tmpdir(), `${FILE_PREFIX}${randomUUID()}.db`);
  const client = createClient({ url: `file:${file}` });
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder });
  await client.execute('PRAGMA foreign_keys = ON');
  return {
    db,
    dispose: async () => {
      client.close();
      await Promise.all(['', '-journal', '-wal', '-shm'].map((suffix) => removeUnlessLocked(file + suffix)));
    },
  };
}
