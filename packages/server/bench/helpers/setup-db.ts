import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';
import { BENCH_TMP_ENV } from './global-setup.js';

// Runs before a bench file's own imports. `src/env.ts` reads DATABASE_URL when it
// is first imported, so the URL has to be in place by then: BENCH_DATABASE_URL
// when the run targets a database the developer chose (Postgres), otherwise a
// fresh SQLite file, so no file inherits rows from the one before it.
process.env.DATABASE_URL =
  process.env.BENCH_DATABASE_URL ??
  path.join(process.env[BENCH_TMP_ENV] ?? os.tmpdir(), `bench-${randomUUID()}.db`);

afterAll(async () => {
  const { closeBenchDb } = await import('./db.js');
  await closeBenchDb();
});
