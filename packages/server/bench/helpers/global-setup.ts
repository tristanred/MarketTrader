import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Env var naming the directory every bench file puts its database in. */
export const BENCH_TMP_ENV = 'MARKETTRADER_BENCH_TMP';

const PREFIX = 'markettrader-bench-';
const STALE_AFTER_MS = 60 * 60_000;

function remove(dir: string): boolean {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes directories an earlier run could not: a worker that still has a
 * database open holds its files, and on Windows those cannot be deleted until
 * the process is gone, which is after this run's own teardown.
 */
function sweepStale(): void {
  for (const name of readdirSync(os.tmpdir())) {
    if (!name.startsWith(PREFIX)) continue;
    const dir = path.join(os.tmpdir(), name);
    try {
      if (Date.now() - statSync(dir).mtimeMs > STALE_AFTER_MS) remove(dir);
    } catch {
      // Raced with another run's cleanup; nothing left to do.
    }
  }
}

/** Creates the run's temp directory before any worker starts and removes it afterwards. */
export default function setup(): () => void {
  sweepStale();
  const dir = mkdtempSync(path.join(os.tmpdir(), PREFIX));
  process.env[BENCH_TMP_ENV] = dir;
  return () => {
    remove(dir);
  };
}
