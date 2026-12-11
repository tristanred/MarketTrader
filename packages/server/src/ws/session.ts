import type { FastifyInstance, FastifyRequest } from 'fastify';
import { inArray } from 'drizzle-orm';
import type { WebSocket } from 'ws';
import type { ZodType } from 'zod';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import { ACCESS_TOKEN_TYPE } from '../plugins/jwt.js';
import { loadAccount } from '../limits/account.js';
import { withPrivilegedIp } from '../limits/rate.js';
import type { RateLimitOptions } from '@fastify/rate-limit';
import { extractSubprotocolToken } from './subprotocol.js';
import {
  WS_INVALID_FRAME_CLOSE_CODE,
  WS_LIMIT_EXCEEDED_CLOSE_CODE,
  WS_POLICY_CLOSE_CODE,
} from './close-codes.js';
import { admitConnection, type WsLimitDeps, type WsSubject } from './limits.js';

/**
 * Frames a socket may send while its admission is in flight. A browser sends
 * one `subscribe` from `onopen`, plus a debounced re-send if its symbols change
 * during a slow admission; past this the peer is flooding, and an accepted one
 * is closed with {@link WS_INVALID_FRAME_CLOSE_CODE}.
 */
export const MAX_FRAMES_DURING_ADMISSION = 8;

/** Claims read off the upgrade credential. `exp` is seconds since the epoch. */
interface AccessClaims {
  id: string;
  username: string;
  type?: string;
  exp?: number;
}

/** An admitted, registered socket and what admission learned about it. */
export interface WsSession<G> {
  readonly socket: WebSocket;
  readonly subject: WsSubject;
  /** What the route's {@link WsSessionSpec.authorize} granted, e.g. the game membership. */
  readonly grant: G;
  /** Token expiry, seconds since the epoch; the sweep closes the socket once it passes. */
  readonly expiresAt: number;
  /** ISO-8601, taken just before the socket entered the registry. */
  readonly registeredAt: string;
}

/** A route's answer to "may this account hold this socket?"; `reason` becomes the 1008 close reason. */
export type WsAuthorization<G> = { ok: true; grant: G } | { ok: false; reason: string };

/** Where admitted sockets live while open: the route's broadcast registry. */
export interface WsSessionRegistry<G> {
  add(socket: WebSocket, userId: string, grant: G): void;
  remove(socket: WebSocket, grant: G): void;
  /** Every registered socket; the sweep snapshots it before its first await. */
  sockets(): Iterable<WebSocket>;
}

/**
 * The frames a route accepts. A frame that fails `schema` closes the socket
 * with {@link WS_INVALID_FRAME_CLOSE_CODE}; a valid one reaches `apply` only
 * once admission has succeeded, in arrival order.
 */
export interface WsInbound<G, F> {
  schema: ZodType<F>;
  apply(session: WsSession<G>, frame: F): Promise<void>;
}

/**
 * What a socket route supplies; everything else about the session is
 * {@link createWsSessions}'s. `R` is the route's request type, so `authorize`
 * can read typed params.
 */
export interface WsSessionSpec<G, F, R extends FastifyRequest = FastifyRequest> {
  /** Log prefix, e.g. `ws` → "ws revalidation sweep failed". */
  name: string;
  /** The revalidation sweep's job name on `app.backgroundWork`, e.g. `ws-revalidation`; unique per app. */
  sweepName: string;
  /** Per-IP upgrades per minute, before the privileged-IP multiplier. */
  upgradesPerMinute: number;
  registry: WsSessionRegistry<G>;
  /** Runs alongside the connection-cap check; a refusal is reported ahead of the cap. */
  authorize(subject: WsSubject, request: R): Promise<WsAuthorization<G>>;
  /**
   * Re-runs `authorize` for the sweep, batched: returns the sessions still
   * allowed. Only sessions with a live token and an enabled account are passed.
   * Omit when the grant cannot be revoked short of the account.
   */
  reauthorize?(sessions: readonly WsSession<G>[]): Promise<ReadonlySet<WsSession<G>>>;
  /** Omit when the route accepts no frames: any data frame then closes the socket with 4400. */
  inbound?: WsInbound<G, F>;
  /** After-admission work, e.g. a replay; runs with every listener already attached. */
  onAdmitted?(session: WsSession<G>): Promise<void>;
}

/** One route's sockets: mount `routeConfig` and `accept` on a `{ websocket: true }` route. */
export interface WsSessions<R extends FastifyRequest = FastifyRequest> {
  readonly routeConfig: { rateLimit: RateLimitOptions; otel: false };
  /** The route handler's body: returns once admission and `onAdmitted` are done. */
  accept(socket: WebSocket, request: R): Promise<void>;
}

/**
 * Closes a socket with `code`, swallowing the throw from one already closing.
 * The code is explicit at every call site because the client branches on it:
 * {@link WS_POLICY_CLOSE_CODE} costs a token refresh,
 * {@link WS_INVALID_FRAME_CLOSE_CODE} and {@link WS_LIMIT_EXCEEDED_CLOSE_CODE} do not.
 */
function closeSocket(socket: WebSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // Already closing or closed — nothing to revoke.
  }
}

/** Parses one inbound frame against `frameSchema`; undefined for bad JSON or a schema miss. */
function decodeFrame<F>(frameSchema: ZodType<F>, raw: Buffer): F | undefined {
  let json: unknown;
  try {
    json = JSON.parse(raw.toString());
  } catch {
    return undefined;
  }
  const parsed = frameSchema.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The authenticated socket session both live routes share: credential
 * admission from the `Sec-WebSocket-Protocol` offer, the route's authorization,
 * the per-user connection cap, registration paired with removal, inbound frame
 * validation, and the revalidation sweep — with every listener attached before
 * the first await. Call once per route plugin, before `app.backgroundWork`
 * starts: the sweep is a job there, so it never overlaps itself and app close
 * waits for one in flight. Throws if the app has no `backgroundWork`.
 *
 * @param revalidateIntervalMs - `WS_REVALIDATE_INTERVAL_MS`; tests pass a small value.
 */
export function createWsSessions<G, F = never, R extends FastifyRequest = FastifyRequest>(
  app: FastifyInstance,
  db: Db,
  wsLimits: WsLimitDeps,
  spec: WsSessionSpec<G, F, R>,
  revalidateIntervalMs: number,
): WsSessions<R> {
  // WeakMap rather than a field on a registry entry: a socket that vanishes
  // without firing `close` cannot leak an entry here.
  const sessions = new WeakMap<WebSocket, WsSession<G>>();

  /** The upgrade credential, verified; or the 1008 reason to refuse it with. */
  function readCredential(
    request: FastifyRequest,
  ): { userId: string; expiresAt: number } | { refused: string } {
    const token = extractSubprotocolToken(request.headers['sec-websocket-protocol']);
    if (!token) return { refused: 'Missing token' };
    let claims: AccessClaims;
    try {
      claims = app.jwt.verify<AccessClaims>(token);
    } catch {
      return { refused: 'Invalid token' };
    }
    // Only the 15-minute access token may authenticate a connection.
    // Demanding a positive `access` claim rather than denying `refresh`
    // also fails closed on an unstamped token.
    if (claims.type !== ACCESS_TOKEN_TYPE || typeof claims.exp !== 'number') {
      return { refused: 'Invalid token' };
    }
    return { userId: claims.id, expiresAt: claims.exp };
  }

  /** Decides one upgrade and registers the socket; null when it was refused or the peer left. */
  async function admit(socket: WebSocket, request: R): Promise<WsSession<G> | null> {
    const credential = readCredential(request);
    if ('refused' in credential) {
      closeSocket(socket, WS_POLICY_CLOSE_CODE, credential.refused);
      return null;
    }

    // Same live account read the REST guard does, so a disabled or deleted
    // account cannot open a socket with a token minted before the change.
    const account = await loadAccount(db, credential.userId);
    if (!account || account.disabled) {
      closeSocket(socket, WS_POLICY_CLOSE_CODE, 'Invalid token');
      return null;
    }

    const subject: WsSubject = { account, ip: request.ip };
    // In parallel, so the cap adds no sequential round trip. Both resolve
    // before the socket is registered, so a refused socket never enters the
    // registry and never counts against its own admission.
    const [authorization, underCap] = await Promise.all([
      spec.authorize(subject, request),
      admitConnection(wsLimits, subject),
    ]);
    if (!authorization.ok) {
      closeSocket(socket, WS_POLICY_CLOSE_CODE, authorization.reason);
      return null;
    }
    if (!underCap) {
      closeSocket(socket, WS_LIMIT_EXCEEDED_CLOSE_CODE, 'Connection limit reached');
      return null;
    }

    // The peer may have left during the awaits above. Its `close` listener has
    // already run and found nothing to remove, so registering now would leave
    // an entry nothing ever removes.
    if (socket.readyState !== 1 /* OPEN */) return null;

    const session: WsSession<G> = {
      socket,
      subject,
      grant: authorization.grant,
      expiresAt: credential.expiresAt,
      registeredAt: new Date().toISOString(),
    };
    sessions.set(socket, session);
    spec.registry.add(socket, account.id, session.grant);
    return session;
  }

  async function accept(socket: WebSocket, request: R): Promise<void> {
    // Assigned synchronously below, before any listener can fire.
    let admission!: Promise<WsSession<G> | null>;

    // Every listener goes on before the first await: `close` fires exactly
    // once, and @fastify/websocket drops a frame that arrives while no
    // `message` listener is attached — the browser sends its first `subscribe`
    // from `onopen`, well inside admission.
    let frames: Promise<void> = Promise.resolve();
    // Chained so frames apply in arrival order, and only after admission:
    // nothing is validated, counted or answered before the credential
    // decision. A refused admission has already answered 1008, so queued
    // frames are simply dropped with the socket.
    const afterAdmission = (step: (session: WsSession<G>) => Promise<void> | void): void => {
      frames = frames
        .then(() => admission.catch(() => null))
        .then(async (session) => {
          // A frame queued behind a close — an invalid frame's, the sweep's,
          // or the peer's — must not spend the route's budget on a dead socket.
          if (!session || socket.readyState !== 1 /* OPEN */) return;
          await step(session);
        })
        .catch((err: unknown) => {
          app.log.error({ err }, `${spec.name} frame handling failed`);
        });
    };
    let admitting = true;
    let queuedDuringAdmission = 0;
    let overflowed = false;
    socket.on('message', (raw: Buffer) => {
      try {
        if (admitting) {
          if (overflowed) return;
          if (queuedDuringAdmission === MAX_FRAMES_DURING_ADMISSION) {
            // Stop retaining frames now; the verdict still waits for the
            // credential decision, so a refused peer hears 1008, not this.
            overflowed = true;
            afterAdmission(() => {
              closeSocket(socket, WS_INVALID_FRAME_CLOSE_CODE, 'Too many frames');
            });
            return;
          }
          queuedDuringAdmission += 1;
        }
        afterAdmission(async (session) => {
          if (overflowed) return;
          const { inbound } = spec;
          // A route that declares no frames accepts none.
          const frame = inbound ? decodeFrame(inbound.schema, raw) : undefined;
          if (!inbound || frame === undefined) {
            // No legitimate client sends one, and answering nothing lets a
            // peer keep probing for free.
            closeSocket(socket, WS_INVALID_FRAME_CLOSE_CODE, 'Invalid frame');
            return;
          }
          await inbound.apply(session, frame);
        });
      } catch (err) {
        app.log.error({ err }, `${spec.name} frame handling failed`);
      }
    });

    const end = (): void => {
      const session = sessions.get(socket);
      if (!session) return;
      sessions.delete(socket);
      spec.registry.remove(socket, session.grant);
    };
    socket.on('close', end);
    socket.on('error', end);

    admission = admit(socket, request);
    const session = await admission.finally(() => {
      admitting = false;
    });
    if (session && spec.onAdmitted) await spec.onAdmitted(session);
  }

  /**
   * Re-runs the upgrade-time decision against current state for every
   * registered socket: token unexpired, account present and enabled, and the
   * route's own authorization. Anything that fails is closed with 1008, each
   * check as soon as it is decided, so a later read that throws leaves the
   * earlier closes standing. Without it a 15-minute credential becomes an
   * unbounded session.
   */
  async function revalidate(): Promise<void> {
    const nowSeconds = Math.floor(Date.now() / 1000);
    // Snapshot before the first await: a close landing mid-query mutates the
    // registry, and iterating it live would throw or skip entries.
    const live: WsSession<G>[] = [];
    for (const socket of [...spec.registry.sockets()]) {
      const session = sessions.get(socket);
      if (!session || session.expiresAt <= nowSeconds) {
        closeSocket(socket, WS_POLICY_CLOSE_CODE, 'Token expired');
        continue;
      }
      live.push(session);
    }
    if (live.length === 0) return;

    const userIds = [...new Set(live.map((session) => session.subject.account.id))];
    const rows = await db
      .select({ id: schema.users.id, disabled: schema.users.disabled })
      .from(schema.users)
      .where(inArray(schema.users.id, userIds));
    const enabled = new Set(rows.filter((row) => !row.disabled).map((row) => row.id));
    // Closed before re-authorization runs, so a throw from the route's read
    // cannot keep open a socket the account read has already condemned.
    const withAccount: WsSession<G>[] = [];
    for (const session of live) {
      if (enabled.has(session.subject.account.id)) withAccount.push(session);
      else closeSocket(session.socket, WS_POLICY_CLOSE_CODE, 'Authorization revoked');
    }
    if (!spec.reauthorize || withAccount.length === 0) return;

    const stillAuthorized = await spec.reauthorize(withAccount);
    for (const session of withAccount) {
      if (!stillAuthorized.has(session)) {
        closeSocket(session.socket, WS_POLICY_CLOSE_CODE, 'Authorization revoked');
      }
    }
  }

  // Required rather than defaulted to a timer of its own: a sweep outside the
  // registry is exactly the overlapping, undrained loop the registry exists to end.
  if (!app.hasDecorator('backgroundWork')) {
    throw new Error(`${spec.name}: the revalidation sweep needs app.backgroundWork`);
  }
  app.backgroundWork.every(
    spec.sweepName,
    revalidateIntervalMs,
    async () => {
      try {
        await revalidate();
      } catch (err) {
        // Fails open deliberately: a database blip must not mass-disconnect
        // every live player, so a failed sweep only logs and the next one
        // revokes. The cost is that a *persistent* database fault extends the
        // revocation window for as long as it lasts. Logged here rather than
        // rethrown so the line keeps the route's name.
        app.log.error({ err }, `${spec.name} revalidation sweep failed`);
      }
    },
    // A revocation, not a poller: an app built with its loops switched off
    // must still close a socket whose access has ended.
    { runsWhenDisabled: true },
  );

  return {
    routeConfig: {
      rateLimit: withPrivilegedIp(wsLimits.config, {
        max: spec.upgradesPerMinute,
        timeWindow: '1 minute',
      }),
      // The "request" is an upgrade that stays open for the length of a
      // session, so a request span would sit unfinished for hours and never
      // describe anything useful.
      otel: false,
    },
    accept,
  };
}
