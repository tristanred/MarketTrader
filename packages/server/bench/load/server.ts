import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { World, WorldSpec } from '../helpers/seed.js';
import { send } from './http.js';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HEALTH_TIMEOUT_MS = 60_000;
const OUTPUT_TAIL_CHARS = 4_000;

/** A server process under load, on a database seeded with one game. */
export interface LoadServer {
  /** `http://127.0.0.1:<port>` */
  baseUrl: string;
  /** `ws://127.0.0.1:<port>` */
  wsUrl: string;
  world: World;
  /** The server's exit code once it has died, else null. A scenario cannot outlive it. */
  exitCode(): number | null;
  /** Kills the server and removes its database. */
  stop(): Promise<void>;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => (address && typeof address === 'object' ? resolve(address.port) : reject(new Error('no port'))));
    });
  });
}

/**
 * The environment the e2e suite gives the server (`playwright.config.ts`): mock
 * upstreams, no logging, no rate limits, no per-user limits. Background
 * intervals keep their defaults, so the workers tick as they do in production
 * rather than at the e2e suite's shortened pace.
 */
function serverEnv(databaseUrl: string, port: number): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DATABASE_URL: databaseUrl,
    JWT_SECRET: 'bench-load-secret-not-used-in-production',
    PORT: String(port),
    NODE_ENV: 'test',
    CORS_ORIGIN: 'http://127.0.0.1:5173',
    STOCK_PROVIDER: 'mock',
    MARKET_STATUS_PROVIDER: 'mock',
    LLM_PROVIDER: 'mock',
    MARKET_HOURS_MODE: 'instant',
    LIMITS_ENABLED: 'false',
    OPENROUTER_API_KEY: '',
    OTEL_EXPORTER_OTLP_ENDPOINT: '',
    POSTHOG_KEY: '',
  };
}

// `node --import tsx` rather than the tsx CLI: the CLI runs the script in a
// child of its own, and killing the CLI on Windows leaves that child serving.
const runTs = (script: string, ...args: string[]) => ['--import', 'tsx', script, ...args];

/**
 * Seeds the database `env` names and returns what was created. The child writes
 * that to `manifestFile` once it has closed the database, so the file is the
 * proof the work is complete; a child that dies after writing it (the database
 * client before ADR-023 could crash a process on Windows while it exited) is
 * reported and the run goes on.
 */
function seed(env: NodeJS.ProcessEnv, spec: WorldSpec, manifestFile: string): World {
  const result = spawnSync(process.execPath, runTs('bench/load/seed-db.ts', JSON.stringify(spec), manifestFile), {
    cwd: serverDir,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (!existsSync(manifestFile)) {
    throw new Error(`seeding failed (exit ${result.status}):\n${result.stderr.slice(-OUTPUT_TAIL_CHARS)}`);
  }
  if (result.status !== 0) {
    console.warn(`  the seeding process finished, then crashed while exiting (code ${result.status}); its database is complete`);
  }
  return JSON.parse(readFileSync(manifestFile, 'utf8')) as World;
}

async function waitForHealth(baseUrl: string, child: ChildProcess, output: () => string): Promise<void> {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited with ${child.exitCode} before it was healthy:\n${output()}`);
    try {
      if ((await send(`${baseUrl}/health`, { timeoutMs: 2_000 })).status === 200) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`server not healthy after ${HEALTH_TIMEOUT_MS} ms:\n${output()}`);
}

/**
 * Seeds a fresh database and starts the real server (`src/index.ts`) on it, in a
 * process of its own so the load client never shares its event loop.
 * `BENCH_DATABASE_URL` replaces the temp SQLite file with a database of the
 * caller's choosing, which must be one they can afford to fill.
 */
export async function startLoadServer(spec: WorldSpec): Promise<LoadServer> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'markettrader-load-'));
  const port = await freePort();
  const env = serverEnv(process.env.BENCH_DATABASE_URL ?? path.join(dir, 'load.db'), port);
  const baseUrl = `http://127.0.0.1:${port}`;

  let world: World;
  try {
    world = seed(env, spec, path.join(dir, 'world.json'));
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }

  const child = spawn(process.execPath, runTs('src/index.ts'), { cwd: serverDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let tail = '';
  const keep = (chunk: Buffer) => {
    tail = (tail + chunk.toString()).slice(-OUTPUT_TAIL_CHARS);
  };
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);

  const stop = async (): Promise<void> => {
    if (child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // A leftover temp directory must not fail a run that has its results.
    }
  };

  try {
    await waitForHealth(baseUrl, child, () => tail);
  } catch (err) {
    await stop();
    throw err;
  }
  return { baseUrl, wsUrl: `ws://127.0.0.1:${port}`, world, exitCode: () => child.exitCode, stop };
}
