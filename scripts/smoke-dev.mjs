#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Starts the real `pnpm dev` and waits for the frontend's dev server to answer
// `/api/health` through its proxy: the bootstrap ran, the server listens, Vite
// is up and can reach it. No test starts the app the way a developer does, so a
// launch that fails on one system only (a server that hangs before it listens,
// for one) would otherwise first be seen by whoever runs `pnpm dev` there.
//
// Needs ports 3000 and 5173 free. Run from the repository root: `pnpm smoke:dev`.
const TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 500;

// A database file of its own, as a developer's run has, deleted afterwards.
// Not `:memory:`: libsql leaves each transaction's connection to the garbage
// collector, and a shared in-memory database is gone once the last of them is
// collected, so a booting server can find its tables missing.
const databaseDir = mkdtempSync(path.join(os.tmpdir(), 'markettrader-smoke-'));

const child = spawn('pnpm dev', {
  // pnpm is a .cmd shim on Windows, which only a shell can start.
  shell: true,
  stdio: ['ignore', 'pipe', 'pipe'],
  // Its own process group, so the whole tree can be stopped at once.
  detached: process.platform !== 'win32',
  env: {
    ...process.env,
    // The environment wins over `.env`. The server creates this database's
    // administrator and prints a password for it; both go when the file does.
    DATABASE_URL: path.join(databaseDir, 'smoke.db'),
    // Asks nothing of a market-data service.
    STOCK_PROVIDER: 'mock',
    MARKET_STATUS_PROVIDER: 'mock',
  },
});

let output = '';
let exited = false;
for (const stream of [child.stdout, child.stderr]) {
  stream.on('data', (chunk) => {
    output += chunk.toString();
    process.stdout.write(chunk);
  });
}
child.on('exit', () => {
  exited = true;
});

function stopTree() {
  if (exited || child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // The group is already gone.
  }
}

function removeDatabase() {
  try {
    // Windows releases a stopped process's files a moment after it is gone.
    rmSync(databaseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // A leftover temp directory must not turn a passing check into a failure.
  }
}

function finish(ok, message) {
  stopTree();
  removeDatabase();
  console.log(`\n[smoke:dev] ${ok ? 'ok' : 'FAILED'}: ${message}`);
  process.exit(ok ? 0 : 1);
}

/** The port Vite reports, once it has: it moves to the next one when 5173 is taken. */
function vitePort() {
  const plain = output.replace(/\x1b\[[0-9;]*m/g, '');
  const match = plain.match(/Local:\s+http:\/\/localhost:(\d+)\//);
  return match ? Number(match[1]) : null;
}

async function apiAnswers(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(2_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const startedAt = Date.now();
const elapsed = () => `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;

while (Date.now() - startedAt < TIMEOUT_MS) {
  if (exited) finish(false, `\`pnpm dev\` exited after ${elapsed()} before the app answered`);
  const port = vitePort();
  if (port !== null && (await apiAnswers(port))) {
    finish(true, `the app answered /api/health through Vite on port ${port} after ${elapsed()}`);
  }
  await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
}

finish(
  false,
  vitePort() === null
    ? `Vite never reported its address within ${TIMEOUT_MS / 1000}s`
    : `Vite came up, but /api/health never answered within ${TIMEOUT_MS / 1000}s: the server is not listening`,
);
