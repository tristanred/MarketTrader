import { hash, verify } from '@node-rs/argon2';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe } from 'vitest';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { signAccessToken, signRefreshToken } from '../../src/plugins/jwt.js';
import { FailedLoginTracker } from '../../src/services/failed-login.js';
import { bearer, createBenchApp, injectOk } from '../helpers/app.js';
import { openBenchDb } from '../helpers/db.js';
import { bench } from '../helpers/bench.js';
import { benchOptions } from '../helpers/options.js';
import { SEED_PASSWORD, seedWorld } from '../helpers/seed.js';

const BATCH = 1000;
const ARGON2_TIME_MS = 2000;

const config = RuntimeConfig.fromEnvironment();
const tracker = new FailedLoginTracker(config);
const saturatedTracker = new FailedLoginTracker(config);
const RETURNING_USERNAMES = Array.from({ length: BATCH }, (_, i) => `returning-${i}`);
let newUsernames = 0;

let app: FastifyInstance;
let identity: { id: string; username: string };
let headers: { authorization: string };
let passwordHash: string;
let refreshToken: string;

beforeAll(async () => {
  const db = await openBenchDb();
  app = await createBenchApp();
  const world = await seedWorld(db, { name: 'auth', players: 2 });
  const [player] = world.players;
  if (!player) throw new Error('no seeded player');
  identity = { id: player.userId, username: player.username };
  headers = bearer(app, player);
  passwordHash = await hash(SEED_PASSWORD);

  const login = await injectOk(app, {
    method: 'POST',
    url: '/auth/login',
    payload: { username: identity.username, password: SEED_PASSWORD },
  });
  const cookie = login.cookies.find((c) => c.name === 'refreshToken');
  if (!cookie) throw new Error('login set no refresh cookie');
  refreshToken = cookie.value;

  for (let i = 0; i < BATCH; i++) tracker.recordFailure(`mistyped-${i}`);
  // Twice the tracker's entry cap, so it is at the cap however the names fall
  // between sweeps, without this file knowing the cap.
  for (let i = 0; i < 10_000; i++) saturatedTracker.recordFailure(`enumerated-${newUsernames++}`);
});

afterAll(async () => {
  await app.close();
});

// Called as `routes/auth.ts` calls them: the library's default parameters.
describe('argon2', () => {
  bench(
    'hash',
    async () => {
      if (!(await hash(SEED_PASSWORD)).startsWith('$argon2')) throw new Error('password not hashed');
    },
    benchOptions({ time: ARGON2_TIME_MS }),
  );

  bench(
    'verify',
    async () => {
      if (!(await verify(passwordHash, SEED_PASSWORD))) throw new Error('password not verified');
    },
    benchOptions({ time: ARGON2_TIME_MS }),
  );
});

describe('jwt', () => {
  bench(
    'signAccessToken',
    () => {
      if (signAccessToken(app, identity).length < 100) throw new Error('token not signed');
    },
    benchOptions(),
  );

  bench(
    'signRefreshToken',
    () => {
      if (signRefreshToken(app, identity).length < 100) throw new Error('token not signed');
    },
    benchOptions(),
  );

  bench(
    'app.jwt.verify',
    () => {
      if (app.jwt.verify<{ id: string }>(refreshToken).id !== identity.id) throw new Error('token not verified');
    },
    benchOptions(),
  );
});

describe('FailedLoginTracker', () => {
  bench(
    'retryAfterMs: username with no failures (1,000 calls)',
    () => {
      let throttled = 0;
      for (let i = 0; i < BATCH; i++) if (tracker.retryAfterMs(identity.username) !== null) throttled++;
      if (throttled !== 0) throw new Error('clean username throttled');
    },
    benchOptions(),
  );

  bench(
    'recordFailure then reset: 1,000 usernames in turn',
    () => {
      let engaged = 0;
      for (const username of RETURNING_USERNAMES) {
        if (tracker.recordFailure(username)) engaged++;
        tracker.reset(username);
      }
      if (engaged !== 0) throw new Error('throttle engaged on a first failure');
    },
    benchOptions(),
  );

  // Several times the row above for one reason: each reset leaves a deleted
  // entry in that name's Map bucket, and V8 walks all of them on the next set
  // until the map rehashes. The cost grows with the number of names tracked.
  bench(
    'recordFailure then reset: one username over and over (1,000 pairs)',
    () => {
      let engaged = 0;
      for (let i = 0; i < BATCH; i++) {
        if (tracker.recordFailure(identity.username)) engaged++;
        tracker.reset(identity.username);
      }
      if (engaged !== 0) throw new Error('throttle engaged on a first failure');
    },
    benchOptions(),
  );

  // One call in 500 pays the sweep: a sort of all 5,000 entries that evicts the
  // 500 oldest. The mean is the amortised cost of a name; the max is the sweep.
  bench(
    'recordFailure: new username at the entry cap',
    () => {
      if (saturatedTracker.recordFailure(`enumerated-${newUsernames++}`)) throw new Error('throttle engaged on a first failure');
    },
    benchOptions(),
  );
});

describe('authentication on a request', () => {
  bench(
    'GET /health (no authentication)',
    async () => void (await injectOk(app, { method: 'GET', url: '/health' })),
    benchOptions(),
  );

  bench(
    'GET /watchlists, none owned (authenticate, then one read)',
    async () => void (await injectOk(app, { method: 'GET', url: '/watchlists', headers })),
    benchOptions(),
  );
});

describe('auth routes', () => {
  bench(
    'POST /auth/login',
    async () =>
      void (await injectOk(app, {
        method: 'POST',
        url: '/auth/login',
        payload: { username: identity.username, password: SEED_PASSWORD },
      })),
    benchOptions({ time: ARGON2_TIME_MS }),
  );

  bench(
    'POST /auth/refresh',
    async () => void (await injectOk(app, { method: 'POST', url: '/auth/refresh', cookies: { refreshToken } })),
    benchOptions(),
  );
});
