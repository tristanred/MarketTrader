import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createTestApp, createTestAppWithDb, createTestDb } from './helpers/app.js';
import { schema } from '../src/db/index.js';
import { RuntimeConfig } from '../src/config/runtime-config.js';
import { buildApp } from '../src/app.js';
import { MockStockProvider } from './helpers/mock-provider.js';
import { MockMarketStatusProvider } from './helpers/mock-market-status.js';

describe('POST /auth/register', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns 201 with token and user on success', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { username: 'alice', password: 'password123' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json<{ token: string; user: { id: string; username: string; groups: string[] } }>();
    expect(typeof body.token).toBe('string');
    expect(body.user.username).toBe('alice');
    expect(typeof body.user.id).toBe('string');
    // Registration grants no group membership, not even to the first account.
    expect(body.user.groups).toEqual([]);
  });

  it('returns 409 when username is already taken', async () => {
    await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { username: 'bob', password: 'password123' },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { username: 'bob', password: 'password456' },
    });
    expect(res.statusCode).toBe(409);
  });

  it('returns 400 when username is missing', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { password: 'password123' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 when password is shorter than 8 characters', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { username: 'carol', password: 'short' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('sets refreshToken HttpOnly cookie on register', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { username: 'fran', password: 'password123' },
    });
    expect(res.statusCode).toBe(201);
    const refreshCookie = res.cookies.find((c) => c.name === 'refreshToken');
    expect(refreshCookie).toBeDefined();
    expect(refreshCookie?.httpOnly).toBe(true);
  });

  it('refresh issued by register works against /auth/refresh and returns the new user', async () => {
    // Register user A, capture cookie.
    const regA = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { username: 'identityA', password: 'password123' },
    });
    const cookieA = regA.cookies.find((c) => c.name === 'refreshToken')?.value ?? '';
    expect(cookieA).not.toBe('');

    // Register user B *with user A's cookie in the jar*. The response must
    // contain a fresh cookie for B; using it on /auth/refresh must return B.
    const regB = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { username: 'identityB', password: 'password123' },
      cookies: { refreshToken: cookieA },
    });
    const cookieB = regB.cookies.find((c) => c.name === 'refreshToken')?.value ?? '';
    expect(cookieB).not.toBe('');
    expect(cookieB).not.toBe(cookieA);

    const refreshRes = await app.inject({
      method: 'POST',
      url: '/auth/refresh',
      cookies: { refreshToken: cookieB },
    });
    expect(refreshRes.statusCode).toBe(200);
    expect(refreshRes.json<{ user: { username: string } }>().user.username).toBe('identityB');
  });
});

describe('POST /auth/login', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createTestApp();
    // seed a user
    await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { username: 'dave', password: 'password123' },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns 200 with token and user on valid credentials', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { username: 'dave', password: 'password123' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ token: string; user: { id: string; username: string } }>();
    expect(typeof body.token).toBe('string');
    expect(body.user.username).toBe('dave');
  });

  it('sets refreshToken HttpOnly cookie on login', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { username: 'dave', password: 'password123' },
    });
    expect(res.statusCode).toBe(200);
    const cookies = res.cookies;
    const refreshCookie = cookies.find((c) => c.name === 'refreshToken');
    expect(refreshCookie).toBeDefined();
    expect(refreshCookie?.httpOnly).toBe(true);
  });

  it('returns 401 on wrong password', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { username: 'dave', password: 'wrongpassword' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns 401 on unknown username', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { username: 'nobody', password: 'password123' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns 400 when body is missing', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('POST /auth/login — per-account throttle', () => {
  let app: FastifyInstance;

  const login = (username: string, password: string) =>
    app.inject({ method: 'POST', url: '/auth/login', payload: { username, password } });

  beforeAll(async () => {
    // The IP limiter stays off so these assert the account throttle alone; it
    // would otherwise fire first, at 5/min.
    app = await buildApp({
      logger: false,
      db: await createTestDb(),
      provider: new MockStockProvider(),
      marketStatusProvider: new MockMarketStatusProvider(),
      disableBackgroundWork: true,
      limits: { disabled: true },
      disableRateLimit: true,
      runtimeConfig: RuntimeConfig.fromEnvironment({
        LOGIN_MAX_FAILED_ATTEMPTS: 3,
        LOGIN_FAILURE_WINDOW_MS: 60_000,
        LOGIN_LOCKOUT_MS: 300_000,
      }),
      leaderboardThrottleMs: 0,
    });
    for (const username of ['throttle-a', 'throttle-b']) {
      await app.inject({
        method: 'POST',
        url: '/auth/register',
        payload: { username, password: 'password123' },
      });
    }
  });

  afterAll(async () => {
    await app.close();
  });

  it('answers 429 with Retry-After once the account hits the threshold', async () => {
    for (let i = 0; i < 3; i++) {
      expect((await login('throttle-a', 'wrong')).statusCode).toBe(401);
    }

    const throttled = await login('throttle-a', 'wrong');
    expect(throttled.statusCode).toBe(429);
    expect(Number(throttled.headers['retry-after'])).toBe(300);

    // Still throttled even with the correct password — the point is that the
    // attacker cannot keep guessing, so the check runs before verification.
    expect((await login('throttle-a', 'password123')).statusCode).toBe(429);
  });

  it('leaves other accounts alone', async () => {
    expect((await login('throttle-b', 'password123')).statusCode).toBe(200);
  });

  it('clears the count after a successful login', async () => {
    expect((await login('throttle-b', 'wrong')).statusCode).toBe(401);
    expect((await login('throttle-b', 'wrong')).statusCode).toBe(401);
    expect((await login('throttle-b', 'password123')).statusCode).toBe(200);

    // Two more failures would have tripped the threshold had it not reset.
    expect((await login('throttle-b', 'wrong')).statusCode).toBe(401);
    expect((await login('throttle-b', 'wrong')).statusCode).toBe(401);
    expect((await login('throttle-b', 'password123')).statusCode).toBe(200);
  });

  it('counts failures for usernames that do not exist', async () => {
    // Behaving differently here would make the throttle an existence oracle.
    for (let i = 0; i < 3; i++) {
      expect((await login('throttle-ghost', 'wrong')).statusCode).toBe(401);
    }
    expect((await login('throttle-ghost', 'wrong')).statusCode).toBe(429);
  });
});

describe('POST /auth/refresh', () => {
  let app: FastifyInstance;
  let refreshCookieValue: string;

  beforeAll(async () => {
    app = await createTestApp();
    await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { username: 'eve', password: 'password123' },
    });
    const loginRes = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { username: 'eve', password: 'password123' },
    });
    const cookie = loginRes.cookies.find((c) => c.name === 'refreshToken');
    refreshCookieValue = cookie?.value ?? '';
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns 200 with a new access token when refresh cookie is valid', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/refresh',
      cookies: { refreshToken: refreshCookieValue },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ token: string; user: { id: string; username: string } }>();
    expect(typeof body.token).toBe('string');
    expect(body.user.username).toBe('eve');
  });

  it('returns 401 when refresh cookie is missing', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/refresh',
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns 401 when refresh cookie is invalid', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/refresh',
      cookies: { refreshToken: 'not.a.valid.jwt' },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('POST /auth/refresh — account kill-switch', () => {
  let app: FastifyInstance;
  let db: Awaited<ReturnType<typeof createTestAppWithDb>>['db'];

  beforeAll(async () => {
    ({ app, db } = await createTestAppWithDb());
  });

  afterAll(async () => {
    await app.close();
  });

  async function registerAndGetRefreshCookie(username: string): Promise<{ id: string; cookie: string }> {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { username, password: 'password123' },
    });
    const id = res.json<{ user: { id: string } }>().user.id;
    const cookie = res.cookies.find((c) => c.name === 'refreshToken')?.value ?? '';
    return { id, cookie };
  }

  it('rejects refresh once the user is disabled (kill-switch takes effect)', async () => {
    const { id, cookie } = await registerAndGetRefreshCookie('frank');

    // Sanity: a valid refresh works before disabling.
    const ok = await app.inject({ method: 'POST', url: '/auth/refresh', cookies: { refreshToken: cookie } });
    expect(ok.statusCode).toBe(200);

    await db.update(schema.users).set({ disabled: true }).where(eq(schema.users.id, id));

    const res = await app.inject({ method: 'POST', url: '/auth/refresh', cookies: { refreshToken: cookie } });
    expect(res.statusCode).toBe(401);
  });

  it('rejects refresh once the user is deleted', async () => {
    const { id, cookie } = await registerAndGetRefreshCookie('grace');
    await db.delete(schema.users).where(eq(schema.users.id, id));

    const res = await app.inject({ method: 'POST', url: '/auth/refresh', cookies: { refreshToken: cookie } });
    expect(res.statusCode).toBe(401);
  });
});

describe('POST /auth/logout', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('clears the refreshToken cookie (Max-Age=0)', async () => {
    const res = await app.inject({ method: 'POST', url: '/auth/logout' });
    expect(res.statusCode).toBe(204);
    const cleared = res.cookies.find((c) => c.name === 'refreshToken');
    expect(cleared).toBeDefined();
    // @fastify/cookie surfaces the cleared cookie with maxAge:0 + empty value.
    expect(cleared?.value).toBe('');
  });

  it('is idempotent — second call still returns 204', async () => {
    const res1 = await app.inject({ method: 'POST', url: '/auth/logout' });
    const res2 = await app.inject({ method: 'POST', url: '/auth/logout' });
    expect(res1.statusCode).toBe(204);
    expect(res2.statusCode).toBe(204);
  });

  // Note: we intentionally do NOT test "logout then refresh with the old
  // cookie fails", because the JWT is stateless — server-side revocation is
  // out of scope (see plan, "Out of scope / follow-ups"). The real protection
  // is the browser dropping the cookie after the Set-Cookie clear; that's
  // covered by the first test above.
});
