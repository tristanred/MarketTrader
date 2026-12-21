import { DatabaseSync } from 'node:sqlite';
import {
  test as base,
  request,
  expect,
  type APIRequestContext,
  type Page,
  type BrowserContext,
} from '@playwright/test';

const API_BASE = 'http://127.0.0.1:3000';

/** Mirrors `ADMIN_GROUP_ID` in `packages/server/src/constants/groups.ts`. */
const ADMIN_GROUP_ID = '00000000-0000-0000-0000-000000000001';

/**
 * Runs `fn` against the server's SQLite file, for the few setups the API has
 * no route for. `node:sqlite` keeps this dependency-free; the server package's
 * Drizzle client is not available to the frontend workspace.
 */
function withDatabase<T>(fn: (db: DatabaseSync) => T): T {
  const file = process.env['E2E_DATABASE_FILE'];
  if (!file) throw new Error('E2E_DATABASE_FILE is unset — see playwright.config.ts');
  // The server holds this same file in WAL mode and writes to it from its
  // background timers. Without a busy timeout the default is 0, so a collision
  // throws "database is locked" and fails every test in the worker.
  const db = new DatabaseSync(file, { timeout: 5000 });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/**
 * Adds a user to the `admin` group. The API exposes no way to create the
 * first admin, on purpose, so the fixture reaches around it. Idempotent, so a
 * worker restart is harmless.
 */
function promoteToAdmin(userId: string): void {
  withDatabase((db) => {
    db.prepare('INSERT OR IGNORE INTO user_groups (user_id, group_id) VALUES (?, ?)').run(
      userId,
      ADMIN_GROUP_ID,
    );
  });
}

/**
 * Turns a game into one created before invite codes existed. Every game now
 * gets a code at creation, so those rows cannot be made through the API.
 */
export function forgetInviteCode(gameId: string): void {
  withDatabase((db) => {
    db.prepare('UPDATE games SET invite_code = NULL WHERE id = ?').run(gameId);
  });
}

// Cookie path emitted by the API server. The Vite dev proxy rewrites this to
// `/api/auth/refresh` on the way back to the browser so it gets sent when the
// SPA calls `/api/auth/refresh`. When we inject cookies straight into a
// Playwright browser context (bypassing the proxy round-trip) we must use the
// already-rewritten path or the browser will not include the cookie.
const BROWSER_REFRESH_COOKIE_PATH = '/api/auth/refresh';

type Creds = { username: string; password: string };

/**
 * An access token lasts 15 minutes and the admin session is made once per
 * worker, so a run longer than that would end with every admin call refused.
 * Past this age the admin logs in again before the next test.
 */
const ADMIN_TOKEN_MAX_AGE_MS = 10 * 60 * 1000;
let adminTokenMintedAt = 0;

type AuthCookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
};

/** Captured state of an authenticated user after a register or login call. */
export type UserSession = {
  username: string;
  password: string;
  userId: string;
  accessToken: string;
  /** Cookies to inject into a browser context to land the SPA logged-in. */
  cookies: AuthCookie[];
  /** Raw refresh token (cookie value). */
  refreshToken: string | null;
  groups: string[];
};

type GameOpts = {
  name?: string;
  startDate?: string;
  endDate?: string;
  startingBalance?: number;
  /** Alias accepted for test ergonomics. Mapped to `startingBalance`. */
  startingCash?: number;
  allowShortSelling?: boolean;
  allowLimitOrders?: boolean;
  allowStopOrders?: boolean;
  allowBracketOrders?: boolean;
  allowGTC?: boolean;
  achievementsEnabled?: boolean;
  visibility?: 'public' | 'private';
  /** Who creates (and so hosts) the game. Defaults to the admin. */
  owner?: UserSession;
};

/** Body of `POST /games/:id/trades`. */
export type OrderInput = {
  symbol: string;
  direction: 'buy' | 'sell';
  quantity: number;
  orderType?: 'market' | 'limit' | 'stop' | 'stop_limit' | 'bracket';
  timeInForce?: 'day' | 'gtc';
  limitPrice?: number;
  stopPrice?: number;
  takeProfitPrice?: number;
  stopLossPrice?: number;
};

/** Trading sessions the mock market clock accepts. */
export type MarketSession = 'OVERNIGHT' | 'PRE' | 'REGULAR' | 'POST' | 'CLOSED';

/** A session a mock price can be said to have been printed in. */
export type PrintSession = Exclude<MarketSession, 'CLOSED'>;

/** One scripted outcome of the next stock-analysis LLM call. */
export type AnalysisStep = {
  /** Parsed model output; omit for a failure. */
  answer?: Record<string, unknown>;
  /** An `LlmErrorCode` to fail with instead. */
  error?: string;
  /** Keeps the call open this long first, to observe the loading state. */
  delayMs?: number;
};

/**
 * Steers the server's mock backends through its `/__e2e` routes (ADR-021).
 * Everything set through it is undone when the test ends.
 */
export type World = {
  /**
   * Every later quote for `symbol` reports `price`; live pages learn it on the next 5 s poll.
   * With `printedIn` the quote says which session printed the price, as of this
   * call — outside the regular session an order fills only at a price from the
   * session that is open. Without it the price reads as just printed.
   */
  setPrice: (symbol: string, price: number, printedIn?: PrintSession) => Promise<void>;
  /** Starts `state` now: a price printed before this call is not a price of the new session. */
  setMarketState: (state: MarketSession) => Promise<void>;
  queueAnalysis: (...steps: AnalysisStep[]) => Promise<void>;
};

/**
 * Overrides live server options through `/admin/config`, as an admin would.
 * Every key touched is reset to its boot value when the test ends.
 */
export type ServerConfig = {
  set: (key: string, value: string | number | boolean) => Promise<void>;
};

/** Subset of the POST /games response that fixtures rely on. */
export type Game = {
  id: string;
  name: string;
};

export type Fixtures = {
  apiClient: APIRequestContext;
  /** Runs before every test; see {@link ADMIN_TOKEN_MAX_AGE_MS}. */
  adminSessionKeptFresh: void;
  registerUser: (opts?: Partial<Creds>) => Promise<UserSession>;
  loginAs: (creds: Creds) => Promise<UserSession>;
  playerUser: UserSession;
  makeGame: (opts?: GameOpts) => Promise<Game>;
  joinedPlayer: (gameId: string) => Promise<UserSession>;
  /** Joins `user` to a game through the API. */
  joinAs: (user: UserSession, gameId: string) => Promise<void>;
  /** The invite code of a game, as one of its members sees it. */
  inviteCodeOf: (member: UserSession, gameId: string) => Promise<string>;
  pageAs: (user: UserSession) => Promise<Page>;
  secondPage: (user: UserSession) => Promise<Page>;
  adminPage: Page;
  playerPage: Page;
  world: World;
  serverConfig: ServerConfig;
  /** Places an order through the API as `user`, and fails the test if it is refused. */
  placeOrder: (user: UserSession, gameId: string, order: OrderInput) => Promise<{ id: string }>;
};

/** `Authorization` header for API calls made on a user's behalf. */
export function bearer(user: UserSession): { Authorization: string } {
  return { Authorization: `Bearer ${user.accessToken}` };
}

export type WorkerFixtures = {
  adminUser: UserSession;
};

export function uniqueName(prefix: string): string {
  // Web Crypto (global, no import) — CSPRNG keeps usernames collision-free
  // without tripping CodeQL's js/insecure-randomness on Math.random().
  const rand = crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000;
  return `${prefix}_${Date.now()}_${rand}`;
}

function extractRefreshToken(headers: Record<string, string>): string | null {
  const raw = headers['set-cookie'];
  if (!raw) return null;
  // Fastify can emit multiple Set-Cookie headers concatenated by newline in
  // Playwright's headers map. Match the first refreshToken value.
  const m = /refreshToken=([^;\s]+)/.exec(raw);
  return m && m[1] ? m[1] : null;
}

function authCookies(refreshToken: string | null): AuthCookie[] {
  if (!refreshToken) return [];
  return [
    {
      name: 'refreshToken',
      value: refreshToken,
      domain: '127.0.0.1',
      path: BROWSER_REFRESH_COOKIE_PATH,
    },
  ];
}

type AuthBody = {
  token: string;
  user: { id: string; username: string; groups: string[] };
};

export const testFixtures = base.extend<Fixtures, WorkerFixtures>({
  apiClient: async ({}, use) => {
    const ctx = await request.newContext({ baseURL: API_BASE });
    await use(ctx);
    await ctx.dispose();
  },

  registerUser: async ({ apiClient }, use) => {
    await use(async (opts) => {
      const username = opts?.username ?? uniqueName('user');
      const password = opts?.password ?? 'correct-horse-battery';
      const res = await apiClient.post('/auth/register', {
        data: { username, password },
      });
      expect(
        res.ok(),
        `register failed: ${res.status()} ${await res.text()}`,
      ).toBeTruthy();
      const body = (await res.json()) as AuthBody;
      const refreshToken = extractRefreshToken(res.headers());
      return {
        username,
        password,
        userId: body.user.id,
        accessToken: body.token,
        cookies: authCookies(refreshToken),
        refreshToken,
        groups: body.user.groups ?? [],
      };
    });
  },

  adminSessionKeptFresh: [
    async ({ adminUser, apiClient }, use) => {
      if (Date.now() - adminTokenMintedAt > ADMIN_TOKEN_MAX_AGE_MS) {
        const res = await apiClient.post('/auth/login', {
          data: { username: adminUser.username, password: adminUser.password },
        });
        expect(res.ok(), `admin re-login failed: ${res.status()} ${await res.text()}`).toBeTruthy();
        const refreshToken = extractRefreshToken(res.headers());
        // In place: every fixture and spec holds this same worker-scoped object.
        adminUser.accessToken = ((await res.json()) as AuthBody).token;
        adminUser.refreshToken = refreshToken;
        adminUser.cookies = authCookies(refreshToken);
        adminTokenMintedAt = Date.now();
      }
      await use();
    },
    { auto: true },
  ],

  loginAs: async ({ apiClient }, use) => {
    await use(async ({ username, password }) => {
      const res = await apiClient.post('/auth/login', {
        data: { username, password },
      });
      expect(
        res.ok(),
        `login failed: ${res.status()} ${await res.text()}`,
      ).toBeTruthy();
      const body = (await res.json()) as AuthBody;
      const refreshToken = extractRefreshToken(res.headers());
      return {
        username,
        password,
        userId: body.user.id,
        accessToken: body.token,
        cookies: authCookies(refreshToken),
        refreshToken,
        groups: body.user.groups ?? [],
      };
    });
  },

  // Worker-scoped. Registration grants no group to anyone, and the server's
  // boot-time admin seed deliberately does not run under NODE_ENV=test, so this
  // fixture writes the membership itself — straight into the SQLite file the
  // server was pointed at by `playwright.config.ts`. That is why the e2e server
  // uses a file DB rather than `:memory:`, which libsql keeps private to the
  // server process.
  //
  // Deterministic credentials, and register-then-login unconditionally so the
  // fixture survives a worker restart (which Playwright does after a test
  // failure with `retries`): on a restart the account already exists and
  // register returns 409, which is fine because the promotion and the login
  // that reads `groups` back both run either way. `promoteToAdmin` is
  // idempotent, so re-running it costs nothing and repairs a half-finished
  // earlier attempt.
  adminUser: [
    async ({}, use) => {
      const ctx = await request.newContext({ baseURL: API_BASE });
      try {
        const username = 'e2e-admin';
        const password = 'correct-horse-battery';

        const registerRes = await ctx.post('/auth/register', {
          data: { username, password },
        });
        if (!registerRes.ok() && registerRes.status() !== 409) {
          throw new Error(
            `admin register failed: ${registerRes.status()} ${await registerRes.text()}`,
          );
        }

        const identify = await ctx.post('/auth/login', { data: { username, password } });
        expect(
          identify.ok(),
          `admin login failed: ${identify.status()} ${await identify.text()}`,
        ).toBeTruthy();
        promoteToAdmin(((await identify.json()) as AuthBody).user.id);

        // Log in again after the promotion so `groups` reflects it.
        const loginRes = await ctx.post('/auth/login', { data: { username, password } });
        expect(
          loginRes.ok(),
          `admin re-login failed: ${loginRes.status()} ${await loginRes.text()}`,
        ).toBeTruthy();
        const body = (await loginRes.json()) as AuthBody;
        adminTokenMintedAt = Date.now();
        const session: UserSession = {
          username,
          password,
          userId: body.user.id,
          accessToken: body.token,
          cookies: authCookies(extractRefreshToken(loginRes.headers())),
          refreshToken: extractRefreshToken(loginRes.headers()),
          groups: body.user.groups ?? [],
        };

        expect(
          session.groups,
          `expected the admin account to be in the admin group, got groups=${JSON.stringify(session.groups)}`,
        ).toContain('admin');
        await use(session);
      } finally {
        await ctx.dispose();
      }
    },
    { scope: 'worker' },
  ],

  playerUser: async ({ registerUser, adminUser }, use) => {
    // Depend on adminUser so the worker-scoped admin exists before any test
    // that needs both. Ordering no longer affects privileges — registration
    // grants none — but several specs assume the admin is already there.
    void adminUser;
    const user = await registerUser();
    await use(user);
  },

  makeGame: async ({ apiClient, adminUser }, use) => {
    await use(async (opts) => {
      const now = Date.now();
      const startDate =
        opts?.startDate ?? new Date(now - 60 * 60 * 1000).toISOString();
      const endDate =
        opts?.endDate ?? new Date(now + 60 * 60 * 1000).toISOString();
      const res = await apiClient.post('/games', {
        headers: bearer(opts?.owner ?? adminUser),
        data: {
          name: opts?.name ?? uniqueName('game'),
          startDate,
          endDate,
          startingBalance:
            opts?.startingBalance ?? opts?.startingCash ?? 100_000,
          ...(opts?.allowShortSelling !== undefined && {
            allowShortSelling: opts.allowShortSelling,
          }),
          ...(opts?.allowLimitOrders !== undefined && {
            allowLimitOrders: opts.allowLimitOrders,
          }),
          ...(opts?.allowStopOrders !== undefined && {
            allowStopOrders: opts.allowStopOrders,
          }),
          ...(opts?.allowBracketOrders !== undefined && {
            allowBracketOrders: opts.allowBracketOrders,
          }),
          ...(opts?.allowGTC !== undefined && { allowGTC: opts.allowGTC }),
          ...(opts?.achievementsEnabled !== undefined && {
            achievementsEnabled: opts.achievementsEnabled,
          }),
          ...(opts?.visibility !== undefined && { visibility: opts.visibility }),
        },
      });
      expect(
        res.ok(),
        `makeGame failed: ${res.status()} ${await res.text()}`,
      ).toBeTruthy();
      const body = (await res.json()) as { id: string; name: string };
      return { id: body.id, name: body.name };
    });
  },

  joinedPlayer: async ({ apiClient, registerUser }, use) => {
    await use(async (gameId) => {
      const user = await registerUser();
      const res = await apiClient.post(`/games/${gameId}/join`, {
        headers: { Authorization: `Bearer ${user.accessToken}` },
      });
      expect(
        res.ok(),
        `join failed: ${res.status()} ${await res.text()}`,
      ).toBeTruthy();
      return user;
    });
  },

  joinAs: async ({ apiClient }, use) => {
    await use(async (user, gameId) => {
      const res = await apiClient.post(`/games/${gameId}/join`, { headers: bearer(user) });
      expect(res.ok(), `join failed: ${res.status()} ${await res.text()}`).toBeTruthy();
    });
  },

  inviteCodeOf: async ({ apiClient }, use) => {
    await use(async (member, gameId) => {
      const res = await apiClient.post(`/games/${gameId}/invite-code`, { headers: bearer(member) });
      expect(res.ok(), `invite code failed: ${res.status()} ${await res.text()}`).toBeTruthy();
      return ((await res.json()) as { inviteCode: string }).inviteCode;
    });
  },

  pageAs: async ({ browser }, use) => {
    const created: BrowserContext[] = [];
    await use(async (user) => {
      const ctx = await browser.newContext();
      created.push(ctx);
      if (user.cookies.length > 0) {
        await ctx.addCookies(user.cookies);
      }
      const page = await ctx.newPage();
      // The SPA calls /api/auth/refresh on load to restore the session from
      // the cookie. Wait for that round-trip so the page is ready in an
      // authenticated state before the test starts.
      const refresh = page
        .waitForResponse(
          (resp) =>
            resp.url().includes('/api/auth/refresh') && resp.status() === 200,
          { timeout: 10_000 },
        )
        .catch(() => null);
      await page.goto('/');
      await refresh;
      return page;
    });
    for (const c of created) await c.close();
  },

  secondPage: async ({ pageAs }, use) => {
    await use(pageAs);
  },

  adminPage: async ({ pageAs, adminUser }, use) => {
    const p = await pageAs(adminUser);
    await use(p);
  },

  playerPage: async ({ pageAs, playerUser }, use) => {
    const p = await pageAs(playerUser);
    await use(p);
  },

  world: async ({ apiClient, adminUser }, use) => {
    const control = async (path: string, data?: unknown) => {
      const res = await apiClient.post(`/__e2e/${path}`, {
        headers: bearer(adminUser),
        ...(data === undefined ? {} : { data }),
      });
      expect(res.status(), `/__e2e/${path} failed: ${await res.text()}`).toBe(204);
    };
    await use({
      setPrice: (symbol, price, printedIn) => control('prices', { symbol, price, ...(printedIn && { printedIn }) }),
      setMarketState: (state) => control('market-state', { state }),
      queueAnalysis: (...steps) => control('llm', { steps }),
    });
    // The mocks are global to the server, so a state left behind would leak
    // into every later spec.
    await control('reset');
  },

  serverConfig: async ({ apiClient, adminUser }, use) => {
    const touched = new Set<string>();
    await use({
      set: async (key, value) => {
        touched.add(key);
        const res = await apiClient.put(`/admin/config/${key}`, {
          headers: bearer(adminUser),
          data: { value },
        });
        expect(res.ok(), `config ${key}=${String(value)} failed: ${await res.text()}`).toBeTruthy();
      },
    });
    for (const key of touched) {
      const res = await apiClient.delete(`/admin/config/${key}`, { headers: bearer(adminUser) });
      expect(res.ok(), `config reset ${key} failed: ${await res.text()}`).toBeTruthy();
    }
  },

  placeOrder: async ({ apiClient }, use) => {
    await use(async (user, gameId, order) => {
      const res = await apiClient.post(`/games/${gameId}/trades`, {
        headers: bearer(user),
        data: order,
      });
      expect(res.ok(), `order refused: ${res.status()} ${await res.text()}`).toBeTruthy();
      // 201 fills at once (`trade`); 202 rests (`orders`) or waits for the open (`pending`).
      const body = (await res.json()) as {
        trade?: { id: string };
        orders?: Array<{ id: string }>;
        pending?: { id: string };
      };
      const id = body.trade?.id ?? body.orders?.[0]?.id ?? body.pending?.id;
      expect(id, `no order id in ${JSON.stringify(body)}`).toBeTruthy();
      return { id: id as string };
    });
  },
});

export const test = testFixtures;
export { expect };
