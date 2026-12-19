import { closeDb, db, type Db } from '../../src/db/index.js';
import { runMigrations } from '../../src/db/migrate.js';

let opened: Promise<Db> | undefined;

/**
 * The server's own database client (`src/db/index.ts`) on this file's database,
 * migrated. Benchmarks use it rather than a test fixture client because the
 * production client is what they are meant to measure.
 */
export function openBenchDb(): Promise<Db> {
  opened ??= runMigrations().then(() => db);
  return opened;
}

/** Closes the client if this file opened it. The setup file calls it after every bench file. */
export async function closeBenchDb(): Promise<void> {
  if (!opened) return;
  opened = undefined;
  await closeDb();
}
