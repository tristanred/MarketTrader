import { drizzle } from 'drizzle-orm/libsql';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { randomUUID } from 'crypto';
import { readdir, rm, stat } from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import * as schema from '../../src/db/schema.sqlite.js';
import type { createTestDb } from './app.js';
import { createSqliteClient } from '../../src/db/sqlite-client.js';

const migrationsFolder = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../drizzle/sqlite');

const FILE_PREFIX = 'markettrader-test-';
// Long enough that no run still in progress owns the file.
const STALE_AFTER_MS = 60 * 60 * 1000;

/**
 * Deletes a file unless the system refuses because it is still open.
 *
 * libsql keeps a database file open after `close()` for as long as a statement
 * prepared on that connection has not been garbage collected. Linux and macOS
 * delete an open file anyway. Windows answers EPERM or EBUSY, and such a file
 * is left for {@link removeStaleDatabases}.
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
 * A path for a database file of this test's own, and the call that deletes the file.
 * Close every client on it before calling `remove`.
 */
export async function createTestDatabaseFile(): Promise<{ file: string; remove: () => Promise<void> }> {
  staleDatabasesRemoved ??= removeStaleDatabases();
  await staleDatabasesRemoved;

  const file = path.join(os.tmpdir(), `${FILE_PREFIX}${randomUUID()}.db`);
  return {
    file,
    remove: async () => {
      await Promise.all(['', '-journal', '-wal', '-shm'].map((suffix) => removeUnlessLocked(file + suffix)));
    },
  };
}

/**
 * A migrated database that no other test can see, for tests that assert on
 * everything a whole-database pass (a worker sweep, an invariant check) did.
 * `createTestDb()` shares one in-memory database per file, and libsql has no
 * private in-memory form that a second connection can open, so this is a temp file.
 * Call `dispose` when the test ends.
 */
export async function createIsolatedTestDb(): Promise<{
  db: Awaited<ReturnType<typeof createTestDb>>;
  dispose: () => Promise<void>;
}> {
  const { file, remove } = await createTestDatabaseFile();
  const client = await createSqliteClient(`file:${file}`);
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder });
  return {
    db,
    dispose: async () => {
      client.close();
      await remove();
    },
  };
}
