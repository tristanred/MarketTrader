import { drizzle } from 'drizzle-orm/libsql';
import { migrate } from 'drizzle-orm/libsql/migrator';
import * as schema from '../../src/db/schema.sqlite.js';
import { ADMIN_GROUP_ID } from '../../src/constants/groups.js';
import { buildApp } from '../../src/app.js';
import type { FastifyInstance } from 'fastify';
import type { StockProvider } from '../../src/providers/index.js';
import type { MarketStatusProvider } from '../../src/providers/market-status/interface.js';
import { MockStockProvider } from './mock-provider.js';
import { MockMarketStatusProvider } from './mock-market-status.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { createSqliteClient } from '../../src/db/sqlite-client.js';
import path from 'path';
import { fileURLToPath } from 'url';
import type { UsageTracker } from '../../src/limits/usage-tracker.js';
import type { LlmClient } from '../../src/providers/llm/interface.js';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.join(__dir, '../../drizzle/sqlite');

export async function createTestDb() {
  // `cache=shared` is the only in-memory URL form libsql exposes for cross-
  // connection sharing within one process. Without it, each transaction's
  // connection sees its own empty DB. Vitest isolates files into separate workers, so
  // there's no cross-file bleed; multiple createTestDb() calls within a single
  // file do share state, which is fine as long as fixtures use unique IDs.
  // The server's own client, so tests run on what production runs on: a connection
  // per transaction, each closed, with foreign keys enforced.
  const client = await createSqliteClient('file::memory:?cache=shared');
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder });
  return db;
}

/** Extra knobs for {@link createTestAppWithDb}. */
export interface TestAppOptions {
  /** Live options for the app; build with `RuntimeConfig.fromEnvironment({ … })`. */
  runtimeConfig?: RuntimeConfig;
  /**
   * Per-user limits. Disabled unless a test opts in with `{ disabled: false }`,
   * because new accounts are on probation and shared fixtures would trip the
   * reduced quotas.
   */
  limits?: { disabled?: boolean };
  /** Inject to inspect what the app's usage hooks recorded. */
  usageTracker?: UsageTracker;
  /**
   * LLM for stock analysis. Off (null) unless a test injects a fake, so a
   * developer's `OPENROUTER_API_KEY` can never make the suite call the network.
   */
  llmClient?: LlmClient | null;
}

export async function createTestApp(
  provider?: StockProvider,
  marketStatusProvider?: MarketStatusProvider,
  options: TestAppOptions = {},
): Promise<FastifyInstance> {
  return (await createTestAppWithDb(provider, marketStatusProvider, options)).app;
}

/**
 * Like {@link createTestApp} but also returns the backing `db` and the app's
 * `config`, for tests that assert on persisted state or apply a runtime override.
 */
export async function createTestAppWithDb(
  provider?: StockProvider,
  marketStatusProvider?: MarketStatusProvider,
  options: TestAppOptions = {},
): Promise<{
  app: FastifyInstance;
  db: Awaited<ReturnType<typeof createTestDb>>;
  config: RuntimeConfig;
}> {
  const db = await createTestDb();
  const config = options.runtimeConfig ?? RuntimeConfig.fromEnvironment();
  // No background loops (app.backgroundWork starts nothing): their ticks would
  // write the shared database between a test's steps. Worker suites drive
  // their ticks directly.
  const app = await buildApp({
    logger: false,
    db,
    provider: provider ?? new MockStockProvider(),
    marketStatusProvider: marketStatusProvider ?? new MockMarketStatusProvider(),
    disableBackgroundWork: true,
    disableRateLimit: true,
    // Same reasoning as disableRateLimit: shared fixtures make repeated bad-password
    // calls that would otherwise trip the per-account throttle. Tests that exercise
    // it build their own app.
    loginThrottle: { disabled: true },
    leaderboardThrottleMs: 0,
    runtimeConfig: config,
    limits: options.limits ?? { disabled: true },
    ...(options.usageTracker ? { usageTracker: options.usageTracker } : {}),
    llmClient: options.llmClient ?? null,
  });
  return { app, db, config };
}

let promotionDb: Awaited<ReturnType<typeof createTestDb>> | undefined;

/**
 * Registers a user through `POST /auth/register` and then adds it to the
 * `admin` group directly.
 *
 * The register route grants no group membership to anyone, and the boot-time
 * seed in `src/db/seed-admin.ts` deliberately does not run under tests, so this
 * is how a test obtains an administrator. Membership is read from the database
 * on every request, so the token issued at register works unchanged afterwards.
 */
export async function registerAdmin(
  app: FastifyInstance,
  username: string,
  password = 'password123',
): Promise<{ token: string; refreshToken: string; userId: string; username: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { username, password },
  });
  if (res.statusCode !== 201) {
    throw new Error(`registerAdmin: register failed: ${res.statusCode} ${res.body}`);
  }
  const body = res.json<{ token: string; user: { id: string; username: string } }>();

  // Every handle opened here points at the same shared in-memory database, so
  // this works whether the caller built its app with createTestApp or its own db.
  promotionDb ??= await createTestDb();
  await promotionDb
    .insert(schema.userGroups)
    .values({ userId: body.user.id, groupId: ADMIN_GROUP_ID });

  return {
    token: body.token,
    refreshToken: res.cookies.find((c) => c.name === 'refreshToken')?.value ?? '',
    userId: body.user.id,
    username: body.user.username,
  };
}
