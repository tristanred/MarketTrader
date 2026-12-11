import { and, eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { GameStatus } from '@markettrader/shared';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import type { EventBus } from '../events/bus.js';
import { computeLeaderboard } from './leaderboard.js';
import { finalizeSnapshotStats } from './game-player-stats.js';
import { recordSnapshot } from './portfolio-snapshot.js';

/** The columns a status computation reads. Any `games` row satisfies it. */
export type GameRecord = { id: string; startDate: string; endDate: string; status: GameStatus };

/** What a {@link GameLifecycle} needs. The bus is not optional: a transition without it loses its effects. */
export interface GameLifecycleDeps {
  db: Db;
  bus: EventBus;
  logger?: FastifyBaseLogger;
}

/**
 * Derives the correct status for a game based on the current time.
 * Once a game is stored as `'ended'` it stays ended regardless of dates.
 */
function computeStatus(game: GameRecord, now: string): GameStatus {
  if (game.status === 'ended') return 'ended';
  if (now >= game.endDate) return 'ended';
  if (now >= game.startDate) return 'active';
  return 'pending';
}

// pending → active → ended is the longest forward chain, so an observer can
// lose the guarded write at most twice to other observers. More losses mean
// something is rewriting the status backwards (an admin override) as fast as
// time moves it forward.
const MAX_TRANSITION_ATTEMPTS = 3;

/**
 * Owns a game's lifecycle. A status transition is a guarded write — exactly one
 * observer wins it — and the winner runs the transition's effects
 * (`game.started`; or the final snapshot, stats flush and `game.ended`).
 */
export class GameLifecycle {
  private readonly db: Db;
  private readonly bus: EventBus;
  private readonly logger: FastifyBaseLogger | undefined;

  constructor(deps: GameLifecycleDeps) {
    this.db = deps.db;
    this.bus = deps.bus;
    this.logger = deps.logger;
  }

  /**
   * Brings the game's stored status up to date with `now` and returns it.
   * `game` may be stale: if another writer moved the status first, the stored
   * row is re-read and the computation repeated, so the effects of each
   * transition run once, in whichever call wins it.
   *
   * @param now - ISO 8601 "current time"; overridable in tests.
   */
  async recomputeStatus(game: GameRecord, now = new Date().toISOString()): Promise<GameStatus> {
    let seen = game;
    for (let attempt = 0; attempt < MAX_TRANSITION_ATTEMPTS; attempt++) {
      const next = computeStatus(seen, now);
      if (next === seen.status) return next;
      const won = await this.db
        .update(schema.games)
        .set({ status: next })
        .where(and(eq(schema.games.id, seen.id), eq(schema.games.status, seen.status)))
        .returning({ id: schema.games.id });
      if (won.length > 0) {
        await this.runTransitionEffects(seen.id, next, now);
        return next;
      }
      const [fresh] = await this.db
        .select({
          id: schema.games.id,
          startDate: schema.games.startDate,
          endDate: schema.games.endDate,
          status: schema.games.status,
        })
        .from(schema.games)
        .where(eq(schema.games.id, seen.id))
        .limit(1);
      // Deleted between the caller's read and now: nothing left to transition.
      if (!fresh) return next;
      seen = fresh;
    }
    throw new Error(`game ${game.id}: status kept changing under ${MAX_TRANSITION_ATTEMPTS} observations`);
  }

  /** {@link recomputeStatus} for several games at once; returns `gameId → status`. */
  async recomputeStatuses(
    games: GameRecord[],
    now = new Date().toISOString(),
  ): Promise<Map<string, GameStatus>> {
    const result = new Map<string, GameStatus>();
    await Promise.all(
      games.map(async (game) => {
        result.set(game.id, await this.recomputeStatus(game, now));
      }),
    );
    return result;
  }

  private async runTransitionEffects(gameId: string, to: GameStatus, now: string): Promise<void> {
    if (to === 'active') {
      void this.bus.emit({ type: 'game.started', gameId, startedAt: now });
    } else if (to === 'ended') {
      await this.finish(gameId, now);
    }
  }

  private async finish(gameId: string, now: string): Promise<void> {
    const { db, bus } = this;
    // Best-effort: a failure here must not undo the status, which has already
    // been written, so `game.ended` still goes out — with no ranking.
    try {
      // One final snapshot so the latest portfolio values feed the day counters
      // before they are flushed. recordSnapshot also emits `snapshot.recorded`
      // per player, so day-counter achievements evaluate the pre-flush state.
      await recordSnapshot(db, gameId, bus);

      const entries = await computeLeaderboard(db, gameId);
      const gpRows = await db
        .select({ id: schema.gamePlayers.id, userId: schema.gamePlayers.userId })
        .from(schema.gamePlayers)
        .where(eq(schema.gamePlayers.gameId, gameId));
      const gpByUser = new Map(gpRows.map((r) => [r.userId, r.id]));
      const finalRanking = entries
        .map((e) => {
          const gpId = gpByUser.get(e.playerId);
          return gpId ? { gamePlayerId: gpId, rank: e.rank, totalValue: e.totalValue } : null;
        })
        .filter((r): r is NonNullable<typeof r> => r !== null);

      // applySnapshotStats only advances day counters on rollover, so the last
      // day would otherwise be dropped. Re-emitting `snapshot.recorded` lets
      // day-counter achievements see the advanced counters and unlock.
      const totalPlayers = finalRanking.length;
      if (totalPlayers > 0) {
        await Promise.all(
          finalRanking.map((r) => finalizeSnapshotStats(db, r.gamePlayerId, totalPlayers)),
        );
        for (const r of finalRanking) {
          void bus.emit({
            type: 'snapshot.recorded',
            gameId,
            gamePlayerId: r.gamePlayerId,
            totalValue: r.totalValue,
            rank: r.rank,
            totalPlayers,
            capturedAt: now,
          });
        }
      }

      void bus.emit({ type: 'game.ended', gameId, endedAt: now, finalRanking });
    } catch (err) {
      this.logger?.error({ err, gameId }, 'end-of-game finalisation failed; game.ended sent without a ranking');
      void bus.emit({ type: 'game.ended', gameId, endedAt: now, finalRanking: [] });
    }
  }
}
