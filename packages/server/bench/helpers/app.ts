import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../../src/app.js';
import { ADMIN_GROUP_ID } from '../../src/constants/groups.js';
import { schema, type Db } from '../../src/db/index.js';
import { signAccessToken } from '../../src/plugins/jwt.js';
import { openBenchDb } from './db.js';

/**
 * The real app on this file's database: every route, with quotes going through
 * `CachedProvider` over the mock provider as in a running server. No background
 * loop runs, and no rate limit, login throttle or per-user limit applies, so a
 * benchmark times the request and nothing refuses it.
 */
export async function createBenchApp(overrides: Parameters<typeof buildApp>[0] = {}): Promise<FastifyInstance> {
  await openBenchDb();
  const app = await buildApp({
    logger: false,
    disableBackgroundWork: true,
    disableRateLimit: true,
    loginThrottle: { disabled: true },
    limits: { disabled: true },
    llmClient: null,
    ...overrides,
  });
  await app.ready();
  return app;
}

/** An `Authorization` header for a seeded user, minted as login would mint it. */
export function bearer(app: FastifyInstance, user: { userId: string; username: string }): { authorization: string } {
  return { authorization: `Bearer ${signAccessToken(app, { id: user.userId, username: user.username })}` };
}

/** Puts a seeded user in the admin group, as `registerAdmin` in the test helpers does. */
export async function promoteToAdmin(db: Db, userId: string): Promise<void> {
  await db.insert(schema.userGroups).values({ userId, groupId: ADMIN_GROUP_ID });
}

/**
 * `app.inject`, refusing any status but the expected one. A benchmark that
 * times a 401 or a 422 looks fast and measures nothing.
 */
export async function injectOk(
  app: FastifyInstance,
  options: InjectOptions,
  expected = 200,
): Promise<LightMyRequestResponse> {
  const response = await app.inject(options);
  if (response.statusCode !== expected) {
    throw new Error(
      `${options.method ?? 'GET'} ${String(options.url)}: expected ${expected}, got ${response.statusCode} ${response.body.slice(0, 200)}`,
    );
  }
  return response;
}
