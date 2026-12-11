import type { FastifyInstance, FastifyRequest } from 'fastify';
import { and, eq, gt, inArray, isNotNull, asc, lte } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import type { GameClientRegistry } from './registry.js';
import type { AchievementEngine } from '../achievements/engine.js';
import { env } from '../env.js';
import { LIMIT_CATALOGUE } from '../limits/catalogue.js';
import { SlidingWindowCounter } from '../limits/sliding-window.js';
import { admitSubscribe, type WsLimitDeps, type WsSubject } from './limits.js';
import { createWsSessions, type WsAuthorization, type WsSession } from './session.js';

/**
 * Ceiling on a client's active symbol set. The client replaces the whole set on
 * every change, so this has to clear the largest legitimate one — holdings plus
 * every watchlist — while still bounding what a hostile client can retain.
 */
const MAX_SUBSCRIBED_SYMBOLS = 500;

/**
 * The only frame a client may send. Validated rather than cast: without it the
 * `symbols` array is attacker-sized and retained per socket until disconnect.
 */
const clientFrameSchema = z.object({
  event: z.literal('subscribe'),
  data: z.object({
    symbols: z.array(z.string().min(1).max(12)).max(MAX_SUBSCRIBED_SYMBOLS),
  }),
});

type ClientFrame = z.infer<typeof clientFrameSchema>;

/**
 * The game id, shaped as the REST game routes take it plus a length bound: a
 * failure is answered with 400 before the upgrade, so it must never catch a
 * real id (a 36-character UUID).
 */
const gameIdParamsSchema = z.object({ id: z.string().min(1).max(64) });

type GameSocketRequest = FastifyRequest<{ Params: z.infer<typeof gameIdParamsSchema> }>;

/** What admission to a game socket grants: the membership row it was decided on. */
interface GameGrant {
  gameId: string;
  gamePlayerId: string;
  lastSeenUnlockAt: string | null;
}

/**
 * Registers the WebSocket upgrade route for live game events.
 *
 * Admission, the connection cap and the revalidation sweep are the shared
 * session's ({@link createWsSessions}). This route adds what is game-specific:
 * only current members of the game are admitted (and re-checked by the sweep),
 * `subscribe` frames set the socket's price symbols under the per-user
 * `wsSubscribes` window, and on connect any unlocked achievements the player
 * has not yet acknowledged are replayed.
 *
 * @param wsLimits - Per-user socket limits (`wsConnections`, `wsSubscribes`).
 * @param revalidateIntervalMs - Overrides `WS_REVALIDATE_INTERVAL_MS`; tests
 *   pass a small value to observe a sweep without waiting.
 */
export function liveRoute(
  db: Db,
  registry: GameClientRegistry,
  engine: AchievementEngine,
  wsLimits: WsLimitDeps,
  revalidateIntervalMs: number = env.WS_REVALIDATE_INTERVAL_MS,
) {
  return async function (app: FastifyInstance): Promise<void> {
    // One window per app instance, keyed by user, so a client cannot reset its
    // budget by reconnecting. Owned here, not by the session: `subscribe` is
    // this route's frame, and the drop-and-error-frame answer is its protocol.
    const subscribeCounter = new SlidingWindowCounter(LIMIT_CATALOGUE.wsSubscribes.windowMs);

    async function authorize(
      subject: WsSubject,
      request: GameSocketRequest,
    ): Promise<WsAuthorization<GameGrant>> {
      const gameId = request.params.id;
      const [membership] = await db
        .select({ id: schema.gamePlayers.id, lastSeenUnlockAt: schema.gamePlayers.lastSeenUnlockAt })
        .from(schema.gamePlayers)
        .where(
          and(eq(schema.gamePlayers.gameId, gameId), eq(schema.gamePlayers.userId, subject.account.id)),
        )
        .limit(1);
      if (!membership) return { ok: false, reason: 'Not a game member' };
      return {
        ok: true,
        grant: { gameId, gamePlayerId: membership.id, lastSeenUnlockAt: membership.lastSeenUnlockAt },
      };
    }

    /** The sweep's half of {@link authorize}: sessions whose player is still in their game. */
    async function stillMembers(
      sessions: readonly WsSession<GameGrant>[],
    ): Promise<ReadonlySet<WsSession<GameGrant>>> {
      const gameIds = [...new Set(sessions.map((s) => s.grant.gameId))];
      const userIds = [...new Set(sessions.map((s) => s.subject.account.id))];
      const rows = await db
        .select({ gameId: schema.gamePlayers.gameId, userId: schema.gamePlayers.userId })
        .from(schema.gamePlayers)
        .where(
          and(
            inArray(schema.gamePlayers.gameId, gameIds),
            inArray(schema.gamePlayers.userId, userIds),
          ),
        );
      const members = new Set(rows.map((row) => `${row.gameId}\u0000${row.userId}`));
      return new Set(
        sessions.filter((s) => members.has(`${s.grant.gameId}\u0000${s.subject.account.id}`)),
      );
    }

    async function applySubscribe(session: WsSession<GameGrant>, frame: ClientFrame): Promise<void> {
      // Dropped rather than closed: a close hands the client a fresh socket
      // whose first act is to re-subscribe, which throttles nothing.
      if (!(await admitSubscribe(wsLimits, subscribeCounter, session.subject))) {
        registry.sendToSocket(session.socket, {
          event: 'error',
          data: { code: 'LIMIT_EXCEEDED', limit: 'wsSubscribes' },
        });
        return;
      }

      const entry = registry.getEntry(session.grant.gameId, session.socket);
      if (!entry) return;
      // Replace, not append: the client sends the full active set on every
      // change, and additive merging would broadcast forever to symbols the
      // user has dropped (e.g. when switching lists).
      entry.subscriptions.clear();
      for (const symbol of frame.data.symbols) entry.subscriptions.add(symbol.toUpperCase());
    }

    /** Replays unlocked achievements the player has not yet acknowledged. */
    async function replayAchievements(session: WsSession<GameGrant>): Promise<void> {
      const { gameId, gamePlayerId, lastSeenUnlockAt } = session.grant;
      // Wrapped so a DB error never breaks the WS connection.
      try {
        const since = lastSeenUnlockAt ?? '1970-01-01T00:00:00.000Z';
        const unacked = await db
          .select({
            achievementKey: schema.achievementProgress.achievementKey,
            unlockedAt: schema.achievementProgress.unlockedAt,
          })
          .from(schema.achievementProgress)
          .where(
            and(
              eq(schema.achievementProgress.gamePlayerId, gamePlayerId),
              isNotNull(schema.achievementProgress.unlockedAt),
              gt(schema.achievementProgress.unlockedAt, since),
              // Ceiling: any unlock after registeredAt is the engine's job to
              // broadcast live (the socket is already registered). Without this
              // bound we'd race the engine and double-deliver unlocks that fire
              // during the SELECT.
              lte(schema.achievementProgress.unlockedAt, session.registeredAt),
            ),
          )
          .orderBy(asc(schema.achievementProgress.unlockedAt));

        for (const row of unacked) {
          const def = engine.getDefinition(row.achievementKey);
          // Skip achievements whose definition has been removed from the codebase
          if (!def) continue;
          registry.sendToSocket(session.socket, {
            event: 'achievement_unlocked',
            data: {
              gamePlayerId,
              achievementKey: def.key,
              name: def.name,
              description: def.description,
              rarity: def.rarity,
              icon: def.icon,
              // row.unlockedAt is non-null — guaranteed by the isNotNull filter above
              unlockedAt: row.unlockedAt!,
              replayed: true,
            },
          });
        }
      } catch (err) {
        app.log.error({ err, gameId, gamePlayerId }, 'achievement replay failed');
      }
    }

    const sessions = createWsSessions<GameGrant, ClientFrame, GameSocketRequest>(
      app,
      db,
      wsLimits,
      {
        name: 'ws',
        sweepName: 'ws-revalidation',
        upgradesPerMinute: 10,
        registry: {
          add: (socket, userId, grant) => registry.add(grant.gameId, userId, socket),
          remove: (socket, grant) => registry.remove(grant.gameId, socket),
          sockets: () => registry.sockets(),
        },
        authorize,
        reauthorize: stillMembers,
        inbound: { schema: clientFrameSchema, apply: applySubscribe },
        onAdmitted: replayAchievements,
      },
      revalidateIntervalMs,
    );

    app.get<{ Params: z.infer<typeof gameIdParamsSchema> }>(
      '/games/:id/live',
      { websocket: true, schema: { params: gameIdParamsSchema }, config: sessions.routeConfig },
      (socket, request) => sessions.accept(socket, request),
    );
  };
}
