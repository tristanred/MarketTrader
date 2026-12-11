import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AddressInfo } from 'net';
import { createTestDb } from '../helpers/app.js';
import { wsLimitsFor } from '../helpers/ws-limits.js';
import { decorateBackgroundWork } from '../helpers/background-work.js';
import { schema, type Db } from '../../src/db/index.js';
import { registerWebsocket } from '../../src/plugins/websocket.js';
import { registerJwt, signAccessToken } from '../../src/plugins/jwt.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { WS_AUTH_SUBPROTOCOL } from '../../src/ws/subprotocol.js';
import {
  WS_INVALID_FRAME_CLOSE_CODE,
  WS_LIMIT_EXCEEDED_CLOSE_CODE,
  WS_POLICY_CLOSE_CODE,
} from '../../src/ws/close-codes.js';
import {
  createWsSessions,
  MAX_FRAMES_DURING_ADMISSION,
  type WsSession,
  type WsSessionRegistry,
} from '../../src/ws/session.js';

/**
 * The session protocol both live routes share, exercised once on a minimal
 * route. The route's `authorize` and `onAdmitted` are the seams a real route
 * awaits on, so a test holds admission open by holding them — no query
 * ordinals, no database proxy.
 */

const SWEEP_MS = 50;
const CONNECTION_CAP = 2;

/** A promise the test opens by hand, plus a signal that something is waiting on it. */
class Hold {
  private openIt!: () => void;
  private markReached!: () => void;
  readonly opened = new Promise<void>((resolve) => {
    this.openIt = resolve;
  });
  readonly reached = new Promise<void>((resolve) => {
    this.markReached = resolve;
  });

  /** Called by the seam being held: signals arrival, then waits to be opened. */
  async pass(): Promise<void> {
    this.markReached();
    await this.opened;
  }

  open(): void {
    this.openIt();
  }
}

/** The test route's registry: who holds which socket, as a real registry would. */
class TestRegistry implements WsSessionRegistry<string> {
  readonly entries = new Map<WebSocket, string>();
  socketsReads = 0;

  add(socket: WebSocket, userId: string): void {
    this.entries.set(socket, userId);
  }

  remove(socket: WebSocket): void {
    this.entries.delete(socket);
  }

  sockets(): Iterable<WebSocket> {
    this.socketsReads += 1;
    return this.entries.keys();
  }

  countForUser(userId: string): number {
    let count = 0;
    for (const owner of this.entries.values()) if (owner === userId) count += 1;
    return count;
  }
}

const noteSchema = z.object({ event: z.literal('note'), data: z.string() });
type Note = z.infer<typeof noteSchema>;

function waitForOpen(ws: WebSocket, ms = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WS open timeout')), ms);
    ws.once('open', () => { clearTimeout(t); resolve(); });
    ws.once('error', (e) => { clearTimeout(t); reject(e); });
  });
}

function waitForClose(ws: WebSocket, ms = 2000): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WS close timeout')), ms);
    ws.once('close', (code, reason) => { clearTimeout(t); resolve({ code, reason: reason.toString() }); });
  });
}

/** Polls `predicate` until it holds, failing after `ms`. */
async function until(predicate: () => boolean, what: string, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Resolves true when the socket survives `ms` without a close frame. */
function staysOpen(ws: WebSocket, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(true), ms);
    ws.once('close', () => { clearTimeout(t); resolve(false); });
  });
}

describe('the WebSocket session', () => {
  let db: Db;
  let app: FastifyInstance;
  let port: number;
  const registry = new TestRegistry();
  const quietRegistry = new TestRegistry();
  /** Frames `apply` saw, in order, per user. */
  const applied = new Map<string, string[]>();
  const admittedAt = new Map<string, string>();
  const refused = new Set<string>();
  const revoked = new Set<string>();
  let authorizeHold: Hold | null = null;
  let admittedHold: Hold | null = null;
  let quietAuthorizeHold: Hold | null = null;

  beforeAll(async () => {
    db = await createTestDb();
    app = Fastify({ logger: false });
    await registerWebsocket(app);
    await registerJwt(app, db);
    decorateBackgroundWork(app);
    const wsLimits = wsLimitsFor(
      db,
      [registry, quietRegistry],
      RuntimeConfig.fromEnvironment({
        LIMIT_WS_CONNECTIONS_PER_USER: CONNECTION_CAP,
        LIMITS_PROBATION_PERCENT: 100,
      }),
    );

    await app.register(async (scope) => {
      const sessions = createWsSessions<string, Note>(
        scope,
        db,
        wsLimits,
        {
          name: 'test ws',
          sweepName: 'test-ws-revalidation',
          upgradesPerMinute: 1000,
          registry,
          authorize: async (subject) => {
            const userId = subject.account.id;
            if (authorizeHold) await authorizeHold.pass();
            return refused.has(userId)
              ? { ok: false, reason: 'Refused by route' }
              : { ok: true, grant: userId };
          },
          reauthorize: async (sessions: readonly WsSession<string>[]) =>
            new Set(sessions.filter((s) => !revoked.has(s.grant))),
          inbound: {
            schema: noteSchema,
            apply: async (session, frame) => {
              const seen = applied.get(session.grant) ?? [];
              seen.push(frame.data);
              applied.set(session.grant, seen);
            },
          },
          onAdmitted: async (session) => {
            admittedAt.set(session.grant, session.registeredAt);
            if (admittedHold) await admittedHold.pass();
          },
        },
        SWEEP_MS,
      );
      scope.get('/test/live', { websocket: true, config: sessions.routeConfig }, (socket, request) =>
        sessions.accept(socket, request),
      );
    });

    await app.register(async (scope) => {
      const sessions = createWsSessions<null>(
        scope,
        db,
        wsLimits,
        {
          name: 'quiet ws',
          sweepName: 'quiet-ws-revalidation',
          upgradesPerMinute: 1000,
          registry: quietRegistry,
          authorize: async () => {
            if (quietAuthorizeHold) await quietAuthorizeHold.pass();
            return { ok: true, grant: null };
          },
        },
        SWEEP_MS,
      );
      scope.get('/test/quiet', { websocket: true, config: sessions.routeConfig }, (socket, request) =>
        sessions.accept(socket, request),
      );
    });

    await app.listen({ port: 0, host: '127.0.0.1' });
    port = (app.server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    authorizeHold?.open();
    admittedHold?.open();
    quietAuthorizeHold?.open();
    authorizeHold = null;
    admittedHold = null;
    quietAuthorizeHold = null;
    // Isolation: a failed case must not leave a socket that a later
    // `onlyServerSocket` or cap count trips over.
    for (const socket of app.websocketServer.clients) socket.terminate();
    await until(() => app.websocketServer.clients.size === 0, 'server sockets to close');
  });

  afterAll(async () => {
    await app.close();
  });

  async function makeUser(username: string) {
    const [row] = await db
      .insert(schema.users)
      .values({ username, passwordHash: 'unused' })
      .returning({ id: schema.users.id });
    const userId = row!.id;
    return { userId, username, token: signAccessToken(app, { id: userId, username }) };
  }

  const connect = (token: string | null, path = '/test/live') =>
    new WebSocket(
      `ws://127.0.0.1:${port}${path}`,
      token === null ? undefined : [WS_AUTH_SUBPROTOCOL, token],
    );

  /** The server side of the one socket the server currently holds. */
  function onlyServerSocket(): WebSocket {
    const [server, ...rest] = [...app.websocketServer.clients];
    if (!server || rest.length > 0) throw new Error('expected exactly one server socket');
    return server;
  }

  async function serverSocketsDrained(): Promise<void> {
    await until(() => app.websocketServer.clients.size === 0, 'server sockets to close');
  }

  /** Sends `frames` and waits until the server has received every one. */
  async function sendAndDeliver(client: WebSocket, frames: string[]): Promise<void> {
    const server = onlyServerSocket();
    let received = 0;
    const delivered = new Promise<void>((resolve) => {
      const onMessage = () => {
        received += 1;
        if (received < frames.length) return;
        server.off('message', onMessage);
        resolve();
      };
      server.on('message', onMessage);
    });
    for (const frame of frames) client.send(frame);
    await delivered;
  }

  const note = (data: string) => JSON.stringify({ event: 'note', data });

  describe('credential admission', () => {
    it('refuses an upgrade with no token offered', async () => {
      expect(await waitForClose(connect(null))).toEqual({
        code: WS_POLICY_CLOSE_CODE,
        reason: 'Missing token',
      });
    });

    it('refuses a token that does not verify', async () => {
      expect(await waitForClose(connect('garbage'))).toEqual({
        code: WS_POLICY_CLOSE_CODE,
        reason: 'Invalid token',
      });
    });

    it('refuses a refresh token, an untyped token and a token with no expiry', async () => {
      const user = await makeUser('session-claims');
      const tokens = [
        app.jwt.sign({ id: user.userId, username: user.username, type: 'refresh' }, { expiresIn: '7d' }),
        app.jwt.sign({ id: user.userId, username: user.username }, { expiresIn: '15m' }),
        app.jwt.sign({ id: user.userId, username: user.username, type: 'access' }),
      ];
      for (const token of tokens) {
        expect(await waitForClose(connect(token))).toEqual({
          code: WS_POLICY_CLOSE_CODE,
          reason: 'Invalid token',
        });
      }
    });

    it('refuses a disabled or deleted account whose token still verifies', async () => {
      const disabled = await makeUser('session-disabled');
      await db.update(schema.users).set({ disabled: true }).where(eq(schema.users.id, disabled.userId));
      expect((await waitForClose(connect(disabled.token))).code).toBe(WS_POLICY_CLOSE_CODE);

      const deleted = await makeUser('session-deleted');
      await db.delete(schema.users).where(eq(schema.users.id, deleted.userId));
      expect((await waitForClose(connect(deleted.token))).code).toBe(WS_POLICY_CLOSE_CODE);
    });

    it("closes with the route's reason when the route refuses, and never registers", async () => {
      const user = await makeUser('session-refused');
      refused.add(user.userId);
      expect(await waitForClose(connect(user.token))).toEqual({
        code: WS_POLICY_CLOSE_CODE,
        reason: 'Refused by route',
      });
      expect(registry.countForUser(user.userId)).toBe(0);
    });

    it('registers an admitted socket, runs onAdmitted, and removes it on close', async () => {
      const user = await makeUser('session-admitted');
      const before = new Date().toISOString();
      const client = connect(user.token);
      await waitForOpen(client);
      await until(() => admittedAt.has(user.userId), 'onAdmitted');
      expect(registry.countForUser(user.userId)).toBe(1);
      expect(admittedAt.get(user.userId)! >= before).toBe(true);

      client.close();
      await serverSocketsDrained();
      expect(registry.countForUser(user.userId)).toBe(0);
    });
  });

  describe('the per-user connection cap', () => {
    it('refuses a socket past the cap with 4429, counted across routes', async () => {
      const user = await makeUser('session-cap');
      const held = [connect(user.token), connect(user.token, '/test/quiet')];
      await Promise.all(held.map((s) => waitForOpen(s)));
      await until(() => registry.countForUser(user.userId) === 1, 'first socket registered');
      await until(() => quietRegistry.countForUser(user.userId) === 1, 'second socket registered');

      expect(await waitForClose(connect(user.token))).toEqual({
        code: WS_LIMIT_EXCEEDED_CLOSE_CODE,
        reason: 'Connection limit reached',
      });

      // A route refusal outranks the cap: the client must hear 1008, not back off.
      refused.add(user.userId);
      expect((await waitForClose(connect(user.token))).code).toBe(WS_POLICY_CLOSE_CODE);
      refused.delete(user.userId);

      for (const s of held) s.close();
      await serverSocketsDrained();
    });
  });

  describe('the admission window', () => {
    it('applies frames sent during admission once it completes, in arrival order', async () => {
      const user = await makeUser('session-window-frames');
      authorizeHold = new Hold();
      const client = connect(user.token);
      await waitForOpen(client);
      await authorizeHold.reached;

      await sendAndDeliver(client, [note('first'), note('second')]);
      expect(applied.get(user.userId)).toBeUndefined();
      authorizeHold.open();

      await until(() => (applied.get(user.userId)?.length ?? 0) === 2, 'frames applied');
      expect(applied.get(user.userId)).toEqual(['first', 'second']);
      client.close();
      await serverSocketsDrained();
    });

    it('drops queued frames when admission refuses, answering 1008 not 4400', async () => {
      const user = await makeUser('session-window-refused');
      refused.add(user.userId);
      authorizeHold = new Hold();
      const client = connect(user.token);
      await waitForOpen(client);
      await authorizeHold.reached;

      // Invalid on purpose: it must not be judged before the credential decision.
      const closed = waitForClose(client);
      await sendAndDeliver(client, ['not json', note('never')]);
      authorizeHold.open();

      expect((await closed).code).toBe(WS_POLICY_CLOSE_CODE);
      expect(applied.get(user.userId)).toBeUndefined();
    });

    it('applies every frame up to the admission queue bound', async () => {
      const user = await makeUser('session-window-at-bound');
      authorizeHold = new Hold();
      const client = connect(user.token);
      await waitForOpen(client);
      await authorizeHold.reached;

      const frames = Array.from({ length: MAX_FRAMES_DURING_ADMISSION }, (_, i) => `n${i}`);
      await sendAndDeliver(client, frames.map(note));
      authorizeHold.open();

      await until(
        () => (applied.get(user.userId)?.length ?? 0) === frames.length,
        'frames applied',
      );
      expect(applied.get(user.userId)).toEqual(frames);
      expect(await staysOpen(client, 50)).toBe(true);
      client.close();
      await serverSocketsDrained();
    });

    it('closes with 4400 once admitted when admission overflowed its queue', async () => {
      const user = await makeUser('session-window-overflow');
      authorizeHold = new Hold();
      const client = connect(user.token);
      await waitForOpen(client);
      await authorizeHold.reached;

      const closed = waitForClose(client);
      const flood = Array.from({ length: MAX_FRAMES_DURING_ADMISSION + 3 }, (_, i) => note(`n${i}`));
      await sendAndDeliver(client, flood);
      // Not judged before the credential decision.
      expect(await staysOpen(client, 50)).toBe(true);
      authorizeHold.open();

      expect(await closed).toEqual({ code: WS_INVALID_FRAME_CLOSE_CODE, reason: 'Too many frames' });
      await serverSocketsDrained();
      expect(applied.get(user.userId)).toBeUndefined();
    });

    it('still answers 1008 when a refused admission overflowed its queue', async () => {
      const user = await makeUser('session-window-overflow-refused');
      refused.add(user.userId);
      authorizeHold = new Hold();
      const client = connect(user.token);
      await waitForOpen(client);
      await authorizeHold.reached;

      const closed = waitForClose(client);
      const flood = Array.from({ length: MAX_FRAMES_DURING_ADMISSION + 3 }, (_, i) => note(`n${i}`));
      await sendAndDeliver(client, flood);
      authorizeHold.open();

      expect(await closed).toEqual({ code: WS_POLICY_CLOSE_CODE, reason: 'Refused by route' });
      expect(applied.get(user.userId)).toBeUndefined();
    });

    it('applies nothing queued behind a frame that closed the socket', async () => {
      const user = await makeUser('session-window-after-close');
      authorizeHold = new Hold();
      const client = connect(user.token);
      await waitForOpen(client);
      await authorizeHold.reached;

      const closed = waitForClose(client);
      await sendAndDeliver(client, ['not json', note('behind the close')]);
      authorizeHold.open();

      expect((await closed).code).toBe(WS_INVALID_FRAME_CLOSE_CODE);
      await serverSocketsDrained();
      expect(applied.get(user.userId)).toBeUndefined();
    });

    it('never registers a socket whose peer left during admission', async () => {
      const user = await makeUser('session-window-left');
      authorizeHold = new Hold();
      const client = connect(user.token);
      await waitForOpen(client);
      await authorizeHold.reached;

      // Wait for the server side to reach CLOSED, so its one `close` has fired.
      client.close();
      await serverSocketsDrained();
      authorizeHold.open();
      await new Promise((r) => setTimeout(r, SWEEP_MS * 2));

      expect(registry.countForUser(user.userId)).toBe(0);
      expect(admittedAt.has(user.userId)).toBe(false);
    });

    it('removes a socket whose peer left while onAdmitted was in flight', async () => {
      const user = await makeUser('session-window-replay-left');
      admittedHold = new Hold();
      const client = connect(user.token);
      await waitForOpen(client);
      await admittedHold.reached;
      expect(registry.countForUser(user.userId)).toBe(1);

      client.close();
      await serverSocketsDrained();
      admittedHold.open();

      expect(registry.countForUser(user.userId)).toBe(0);
    });

    it('applies a frame sent while onAdmitted is in flight', async () => {
      const user = await makeUser('session-window-replay-frame');
      admittedHold = new Hold();
      const client = connect(user.token);
      await waitForOpen(client);
      await admittedHold.reached;

      await sendAndDeliver(client, [note('during replay')]);
      await until(() => applied.has(user.userId), 'frame applied');
      admittedHold.open();
      expect(applied.get(user.userId)).toEqual(['during replay']);

      client.close();
      await serverSocketsDrained();
    });
  });

  describe('inbound frames', () => {
    it('closes with 4400 on unparseable JSON and on a schema miss', async () => {
      const user = await makeUser('session-frames-invalid');
      for (const bad of ['{not json', JSON.stringify({ event: 'other', data: 'x' })]) {
        const client = connect(user.token);
        await waitForOpen(client);
        const closed = waitForClose(client);
        client.send(bad);
        expect(await closed).toEqual({ code: WS_INVALID_FRAME_CLOSE_CODE, reason: 'Invalid frame' });
        await serverSocketsDrained();
      }
    });

    it('closes with 4400 on any frame to a route that declares none', async () => {
      const user = await makeUser('session-frames-quiet');
      for (const frame of ['{not json', note('well formed')]) {
        const client = connect(user.token, '/test/quiet');
        await waitForOpen(client);
        await until(() => quietRegistry.countForUser(user.userId) === 1, 'socket registered');
        const closed = waitForClose(client);
        client.send(frame);
        expect(await closed).toEqual({ code: WS_INVALID_FRAME_CLOSE_CODE, reason: 'Invalid frame' });
        await serverSocketsDrained();
      }
    });

    it('judges a frame to a route that declares none only after admission', async () => {
      const user = await makeUser('session-frames-quiet-window');
      quietAuthorizeHold = new Hold();
      const client = connect(user.token, '/test/quiet');
      await waitForOpen(client);
      await quietAuthorizeHold.reached;

      const closed = waitForClose(client);
      await sendAndDeliver(client, [note('early')]);
      expect(await staysOpen(client, 50)).toBe(true);
      quietAuthorizeHold.open();
      expect((await closed).code).toBe(WS_INVALID_FRAME_CLOSE_CODE);
    });
  });

  describe('the revalidation sweep', () => {
    it('keeps a still-authorized socket open across sweeps', async () => {
      const user = await makeUser('session-sweep-stable');
      const client = connect(user.token);
      await waitForOpen(client);
      expect(await staysOpen(client, SWEEP_MS * 6)).toBe(true);
      client.close();
      await serverSocketsDrained();
    });

    it('closes a socket once its token expires', async () => {
      const user = await makeUser('session-sweep-expiry');
      const shortLived = app.jwt.sign(
        { id: user.userId, username: user.username, type: 'access' },
        { expiresIn: '1s' },
      );
      const client = connect(shortLived);
      await waitForOpen(client);
      expect(await waitForClose(client, 4000)).toEqual({
        code: WS_POLICY_CLOSE_CODE,
        reason: 'Token expired',
      });
      await serverSocketsDrained();
      expect(registry.countForUser(user.userId)).toBe(0);
    });

    it('closes a socket whose account is disabled', async () => {
      const user = await makeUser('session-sweep-disabled');
      const client = connect(user.token, '/test/quiet');
      await waitForOpen(client);
      await db.update(schema.users).set({ disabled: true }).where(eq(schema.users.id, user.userId));
      expect(await waitForClose(client)).toEqual({
        code: WS_POLICY_CLOSE_CODE,
        reason: 'Authorization revoked',
      });
    });

    it("closes a socket the route's re-authorization no longer allows", async () => {
      const user = await makeUser('session-sweep-revoked');
      const client = connect(user.token);
      await waitForOpen(client);
      revoked.add(user.userId);
      expect(await waitForClose(client)).toEqual({
        code: WS_POLICY_CLOSE_CODE,
        reason: 'Authorization revoked',
      });
      await serverSocketsDrained();
      expect(registry.countForUser(user.userId)).toBe(0);
    });

  });

  describe("the sweep's schedule", () => {
    /**
     * A one-route app of its own on `localDb`, so a sweep a test holds open
     * cannot stall the shared app's sweep tests.
     */
    async function startLocalApp(
      localDb: Db,
      reauthorize?: (sessions: readonly WsSession<string>[]) => Promise<ReadonlySet<WsSession<string>>>,
    ) {
      const local = Fastify({ logger: false });
      await registerWebsocket(local);
      await registerJwt(local, localDb);
      decorateBackgroundWork(local);
      const localRegistry = new TestRegistry();
      await local.register(async (scope) => {
        const sessions = createWsSessions<string>(
          scope,
          localDb,
          wsLimitsFor(localDb, [localRegistry]),
          {
            name: 'local ws',
          sweepName: 'local-ws-revalidation',
            upgradesPerMinute: 1000,
            registry: localRegistry,
            authorize: async (subject) => ({ ok: true, grant: subject.account.id }),
            ...(reauthorize ? { reauthorize } : {}),
          },
          SWEEP_MS,
        );
        scope.get('/t', { websocket: true, config: sessions.routeConfig }, (socket, request) =>
          sessions.accept(socket, request),
        );
      });
      await local.listen({ port: 0, host: '127.0.0.1' });
      const localPort = (local.server.address() as AddressInfo).port;
      const connectLocal = async (
        user: { userId: string; username: string },
        token = signAccessToken(local, { id: user.userId, username: user.username }),
      ) => {
        const client = new WebSocket(`ws://127.0.0.1:${localPort}/t`, [WS_AUTH_SUBPROTOCOL, token]);
        await waitForOpen(client);
        await until(() => localRegistry.countForUser(user.userId) === 1, 'socket registered');
        return client;
      };
      return { local, localRegistry, connectLocal };
    }

    it('still closes what it can decide without the read when re-authorization throws', async () => {
      const healthy = await makeUser('session-sweep-reauth-throws-healthy');
      const disabled = await makeUser('session-sweep-reauth-throws-disabled');
      const expiring = await makeUser('session-sweep-reauth-throws-expiry');
      const { local, connectLocal } = await startLocalApp(db, async () => {
        throw new Error('membership read failed');
      });
      try {
        const healthyClient = await connectLocal(healthy);
        const disabledClient = await connectLocal(disabled);
        const expiringClient = await connectLocal(
          expiring,
          local.jwt.sign({ id: expiring.userId, username: expiring.username, type: 'access' }, { expiresIn: '1s' }),
        );
        await db.update(schema.users).set({ disabled: true }).where(eq(schema.users.id, disabled.userId));

        const stillOpen = staysOpen(healthyClient, 1500);
        expect(await waitForClose(disabledClient)).toEqual({
          code: WS_POLICY_CLOSE_CODE,
          reason: 'Authorization revoked',
        });
        expect(await waitForClose(expiringClient, 4000)).toEqual({
          code: WS_POLICY_CLOSE_CODE,
          reason: 'Token expired',
        });
        // Fails open on what the failed read would have decided.
        expect(await stillOpen).toBe(true);
      } finally {
        await local.close();
      }
    });

    it('refuses to build on an app with no backgroundWork to own the sweep', async () => {
      const bare = Fastify({ logger: false });
      const bareRegistry = new TestRegistry();
      expect(() =>
        createWsSessions<null>(bare, db, wsLimitsFor(db, [bareRegistry]), {
          name: 'bare ws',
          sweepName: 'bare-ws-revalidation',
          upgradesPerMinute: 1000,
          registry: bareRegistry,
          authorize: async () => ({ ok: true, grant: null }),
        }, SWEEP_MS),
      ).toThrow(/needs app\.backgroundWork/);
      await bare.close();
    });

    it('stops sweeping once the app closes', async () => {
      const user = await makeUser('session-sweep-teardown');
      const { local, localRegistry, connectLocal } = await startLocalApp(db);
      await connectLocal(user);

      await new Promise((r) => setTimeout(r, SWEEP_MS * 4));
      // Without this the assertion below would also hold for a timer that never started.
      expect(localRegistry.socketsReads).toBeGreaterThan(0);

      await local.close();
      const atClose = localRegistry.socketsReads;
      await new Promise((r) => setTimeout(r, SWEEP_MS * 6));
      expect(localRegistry.socketsReads).toBe(atClose);
    });

    it('never starts a sweep while the previous one is still running', async () => {
      const user = await makeUser('session-sweep-overlap');
      const hold = new Hold();
      let calls = 0;
      let inFlight = 0;
      let maxInFlight = 0;
      const { local, connectLocal } = await startLocalApp(db, async (sessions) => {
        calls += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await hold.pass();
        } finally {
          inFlight -= 1;
        }
        return new Set(sessions);
      });
      try {
        await connectLocal(user);
        await hold.reached;
        await new Promise((r) => setTimeout(r, SWEEP_MS * 6));
        expect(maxInFlight).toBe(1);

        // The loop carries on once the slow sweep finishes.
        hold.open();
        const afterHold = calls;
        await until(() => calls > afterHold, 'a later sweep');
      } finally {
        hold.open();
        await local.close();
      }
    });

    it('lets app.close() resolve only after a sweep in flight has finished with the database', async () => {
      const user = await makeUser('session-sweep-shutdown');
      // A connection of its own, closed the moment app.close() resolves — the
      // order index.ts follows with closeDb().
      const localDb = await createTestDb();
      const hold = new Hold();
      const events: string[] = [];
      const { local, connectLocal } = await startLocalApp(localDb, async (sessions) => {
        await hold.pass();
        try {
          // A real route's re-authorization reads the database, as the game route's does.
          await localDb.select({ id: schema.users.id }).from(schema.users);
          events.push('read ok');
        } catch {
          events.push('read failed');
        }
        return new Set(sessions);
      });
      await connectLocal(user);
      await hold.reached;

      const closing = local.close().then(() => {
        events.push('app closed');
        localDb.$client.close();
      });
      await new Promise((r) => setTimeout(r, SWEEP_MS * 2));
      hold.open();
      await closing;
      await until(() => events.some((e) => e.startsWith('read')), 'the held sweep to finish');

      expect(events).toEqual(['read ok', 'app closed']);
    });
  });
});
