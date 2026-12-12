import { and, count, eq, inArray, lte, or } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { GameStatus } from '@markettrader/shared';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import { isUniqueConstraintError } from '../db/errors.js';
import type { EventBus } from '../events/bus.js';
import type { ConfigReader } from '../config/runtime-config.js';
import { computeLeaderboard } from './leaderboard.js';
import { finalizeSnapshotStats } from './game-player-stats.js';
import { recordSnapshot } from './portfolio-snapshot.js';
import { generateInviteCode } from './invite-code.js';
import { recordAdminAction } from './admin-audit.js';
import { deleteHoldingsAlongWithOrders } from './holdings.js';
import { resetGameCash } from './cash.js';
import { cancelOpenOrdersInGame, GAME_ENDED } from './order-lifecycle.js';
import type { OrderAnnouncer } from './order-announcer.js';
import { toIsoUtc } from '../limits/account.js';

type GameRow = typeof schema.games.$inferSelect;
type GamePlayerRow = typeof schema.gamePlayers.$inferSelect;

/** The columns a status computation reads. Any `games` row satisfies it. */
export type GameRecord = { id: string; startDate: string; endDate: string; status: GameStatus };

/**
 * What a {@link GameLifecycle} needs. The bus is not optional: a transition
 * without it loses its effects. `config` supplies the live `GAME_MAX_PLAYERS`.
 * Without `announcer`, neither the orders a game's end cancels nor a reset reach any socket.
 */
export interface GameLifecycleDeps {
  db: Db;
  bus: EventBus;
  config: ConfigReader;
  logger?: FastifyBaseLogger;
  announcer?: OrderAnnouncer;
}

/** The settings a new game is created with; bounds are the caller's to check. */
export interface NewGame {
  name: string;
  startDate: string;
  endDate: string;
  startingBalance: number;
  allowShortSelling: boolean;
  allowLimitOrders: boolean;
  allowStopOrders: boolean;
  allowBracketOrders: boolean;
  allowGTC: boolean;
  achievementsEnabled: boolean;
  visibility: 'public' | 'private';
}

/** Outcome of {@link GameLifecycle.create}. `invite_code_exhausted`: five generated codes all collided. */
export type CreateResult =
  | { kind: 'created'; game: GameRow; status: GameStatus }
  | { kind: 'invite_code_exhausted' };

/**
 * Outcome of {@link GameLifecycle.join}, in the order the checks run:
 * `private` means the game is private and no matching invite code was given.
 */
export type JoinResult =
  | { kind: 'not_found' }
  | { kind: 'private' }
  | { kind: 'ended' }
  | { kind: 'already_joined' }
  | { kind: 'full' }
  | { kind: 'joined'; player: GamePlayerRow };

/** Outcome of {@link GameLifecycle.addPlayer}. */
export type AddPlayerResult =
  | { kind: 'game_not_found' }
  | { kind: 'user_not_found' }
  | { kind: 'already_enrolled' }
  | { kind: 'added'; playerId: string };

/**
 * Outcome of {@link GameLifecycle.forceStatus}. `ended_is_final`: the game has
 * ended, and nothing leaves `ended`. `dates_disagree`: the dates give the game
 * `datesSay`, which the next observation would move a forced status back to.
 */
export type ForceStatusResult =
  | { kind: 'not_found' }
  | { kind: 'ended_is_final' }
  | { kind: 'dates_disagree'; datesSay: GameStatus }
  | { kind: 'unchanged'; status: GameStatus }
  | { kind: 'changed'; status: GameStatus };

/** Outcome of {@link GameLifecycle.reset}. `has_dependents`: trades exist and `force` was not set. */
export type ResetResult =
  | { kind: 'not_found' }
  | { kind: 'has_dependents'; executedTrades: number }
  | { kind: 'reset' };

/**
 * The status a game should have at `now`, without writing it; `'ended'` is final.
 * Code without the server's bus uses this rather than {@link GameLifecycle.recomputeStatus},
 * leaving the transition to the server. Throws when a date cannot be read.
 */
export function statusAt(game: GameRecord, now: string): GameStatus {
  if (game.status === 'ended') return 'ended';
  const at = instantOf(now, 'now', game.id);
  if (at >= instantOf(game.endDate, 'endDate', game.id)) return 'ended';
  if (at >= instantOf(game.startDate, 'startDate', game.id)) return 'active';
  return 'pending';
}

// Compared as instants, never as text: postgres-js returns a `timestamp` as
// `YYYY-MM-DD HH:MM:SS` with no zone, which sorts before any ISO string of the
// same day, so a text comparison ends a game at midnight UTC of its end date.
function instantOf(value: string, field: string, gameId: string): number {
  const ms = Date.parse(toIsoUtc(value));
  if (Number.isNaN(ms)) throw new Error(`game ${gameId}: unreadable ${field} ${JSON.stringify(value)}`);
  return ms;
}

// pending → active → ended is the longest forward chain, so an observer can
// lose the guarded write at most twice to other observers. More losses mean
// something is rewriting the status backwards (an admin override) as fast as
// time moves it forward.
const MAX_TRANSITION_ATTEMPTS = 3;

/**
 * Owns a game's lifecycle, and is the only writer of `games.status`. A status
 * transition is a guarded write — exactly one caller wins it — and the winner
 * runs the transition's effects (`game.started`, or the finale in `finish`).
 * `ended` is final.
 */
export class GameLifecycle {
  private readonly db: Db;
  private readonly bus: EventBus;
  private readonly config: ConfigReader;
  private readonly logger: FastifyBaseLogger | undefined;
  private readonly announcer: OrderAnnouncer | undefined;

  constructor(deps: GameLifecycleDeps) {
    this.db = deps.db;
    this.bus = deps.bus;
    this.config = deps.config;
    this.logger = deps.logger;
    this.announcer = deps.announcer;
  }

  /**
   * Creates a game with a fresh invite code and seats its creator, both in one
   * transaction, then brings its status up to date and emits `game.created`
   * and the creator's `player.joined`. Per-user quotas are the caller's to
   * enforce, before this call.
   */
  async create(input: NewGame, creatorId: string): Promise<CreateResult> {
    let created: { game: GameRow; creator: GamePlayerRow } | undefined;
    // The unique index on invite_code makes a collision a hard failure rather
    // than silent corruption, so retry the astronomically unlikely duplicate.
    // One transaction per attempt: on Postgres the failed insert aborts the
    // transaction it runs in, so the retry needs a fresh one.
    for (let attempt = 0; attempt < 5 && !created; attempt++) {
      try {
        created = await this.db.transaction(async (tx) => {
          const [game] = await tx
            .insert(schema.games)
            .values({ ...input, inviteCode: generateInviteCode(), createdBy: creatorId })
            .returning();
          if (!game) throw new Error('game insert returned no row');
          const [creator] = await tx
            .insert(schema.gamePlayers)
            .values({ gameId: game.id, userId: creatorId, cashBalance: input.startingBalance })
            .returning();
          if (!creator) throw new Error('creator seat insert returned no row');
          return { game, creator };
        });
      } catch (err: unknown) {
        if (!isUniqueConstraintError(err)) throw err;
      }
    }
    if (!created) return { kind: 'invite_code_exhausted' };
    const { game, creator } = created;

    const status = await this.recomputeStatus(game);
    void this.bus.emit({
      type: 'game.created',
      gameId: game.id,
      createdByUserId: creatorId,
      visibility: game.visibility,
      allowShortSelling: game.allowShortSelling,
      allowGTC: game.allowGTC,
      createdAt: game.createdAt,
    });
    void this.bus.emit({
      type: 'player.joined',
      gameId: game.id,
      gamePlayerId: creator.id,
      userId: creatorId,
      joinedAt: creator.joinedAt,
      joinSource: 'creator',
    });
    return { kind: 'created', game: { ...game, status }, status };
  }

  /**
   * Seats `userId` in a game and emits `player.joined`. Refuses, in order: an
   * unknown game, a private game without its invite code, an ended game, a
   * seat already held, a full game (`GAME_MAX_PLAYERS`). `admit` runs after
   * every refusal above and just before the insert — the caller's per-user
   * quota checks go there, outside any transaction, and may throw.
   */
  async join(
    gameId: string,
    userId: string,
    opts: { inviteCode?: string | undefined; admit: () => Promise<void> },
  ): Promise<JoinResult> {
    const { db } = this;
    const { gamePlayers } = schema;
    const [game] = await db.select().from(schema.games).where(eq(schema.games.id, gameId)).limit(1);
    if (!game) return { kind: 'not_found' };

    // Re-checked here rather than trusting the caller's listing, which can go
    // stale in an open tab.
    if (game.visibility === 'private' && opts.inviteCode !== game.inviteCode) {
      return { kind: 'private' };
    }

    if ((await this.recomputeStatus(game)) === 'ended') return { kind: 'ended' };

    // Before the caps, so a member at their limit still hears the accurate
    // reason rather than a quota error for a seat they already hold.
    const [already] = await db
      .select({ id: gamePlayers.id })
      .from(gamePlayers)
      .where(and(eq(gamePlayers.gameId, gameId), eq(gamePlayers.userId, userId)))
      .limit(1);
    if (already) return { kind: 'already_joined' };

    // Count-then-insert can overshoot by one under concurrent joins; the cap
    // exists to stop leaderboard flooding, which one extra seat does not enable.
    const [{ players } = { players: 0 }] = await db
      .select({ players: count() })
      .from(gamePlayers)
      .where(eq(gamePlayers.gameId, gameId));
    if (Number(players) >= this.config.get('GAME_MAX_PLAYERS')) return { kind: 'full' };

    await opts.admit();

    let player: GamePlayerRow | undefined;
    try {
      [player] = await db
        .insert(gamePlayers)
        .values({ gameId, userId, cashBalance: game.startingBalance })
        .returning();
    } catch (err: unknown) {
      if (isUniqueConstraintError(err)) return { kind: 'already_joined' };
      throw err;
    }
    if (!player) throw new Error('seat insert returned no row');

    void this.bus.emit({
      type: 'player.joined',
      gameId: player.gameId,
      gamePlayerId: player.id,
      userId,
      joinedAt: player.joinedAt,
      joinSource: opts.inviteCode !== undefined && opts.inviteCode === game.inviteCode ? 'invite_code' : 'public',
    });
    return { kind: 'joined', player };
  }

  /**
   * Admin: seats a user regardless of status, visibility or `GAME_MAX_PLAYERS`,
   * audited in the same transaction. Emits no `player.joined` (current
   * behaviour, see the lifecycle tests).
   */
  async addPlayer(adminId: string, gameId: string, userId: string): Promise<AddPlayerResult> {
    const { db } = this;
    const { gamePlayers } = schema;
    const [game] = await db.select().from(schema.games).where(eq(schema.games.id, gameId)).limit(1);
    if (!game) return { kind: 'game_not_found' };
    const [user] = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, userId)).limit(1);
    if (!user) return { kind: 'user_not_found' };

    const [existing] = await db
      .select({ id: gamePlayers.id })
      .from(gamePlayers)
      .where(and(eq(gamePlayers.gameId, gameId), eq(gamePlayers.userId, userId)))
      .limit(1);
    if (existing) return { kind: 'already_enrolled' };

    const inserted = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(gamePlayers)
        .values({ gameId, userId, cashBalance: Number(game.startingBalance) })
        .returning({ id: gamePlayers.id });
      await recordAdminAction(tx, {
        adminUserId: adminId,
        action: 'game.add_player',
        targetType: 'game',
        targetId: gameId,
        metadata: { userId },
      });
      return row;
    });
    if (!inserted) throw new Error('seat insert returned no row');
    return { kind: 'added', playerId: inserted.id };
  }

  /**
   * Admin: moves a game to `target` through the same guarded transition, and
   * the same effects, as the clock does; audited in the write's transaction.
   * `ended` is final, so leaving it is refused; `pending` / `active` are refused
   * unless the dates agree, since the next observation would move them back.
   */
  async forceStatus(
    adminId: string,
    gameId: string,
    target: GameStatus,
    now = new Date().toISOString(),
  ): Promise<ForceStatusResult> {
    let seen = await this.readRecord(gameId);
    for (let attempt = 0; attempt < MAX_TRANSITION_ATTEMPTS; attempt++) {
      if (!seen) return { kind: 'not_found' };
      if (seen.status === 'ended') {
        return target === 'ended' ? { kind: 'unchanged', status: 'ended' } : { kind: 'ended_is_final' };
      }
      if (target !== 'ended') {
        const datesSay = statusAt(seen, now);
        if (datesSay !== target) return { kind: 'dates_disagree', datesSay };
      }
      if (seen.status === target) return { kind: 'unchanged', status: target };
      if (await this.transition(seen, target, now, adminId)) return { kind: 'changed', status: target };
      seen = await this.readRecord(gameId);
    }
    throw new Error(`game ${gameId}: status kept changing under ${MAX_TRANSITION_ATTEMPTS} attempts to force it`);
  }

  /**
   * Admin: deletes the players' trades, holdings and orders and restores their
   * starting cash, audited in the same transaction; `has_dependents` when trades
   * exist unless `force`. Status, snapshots, stats and achievements are kept, so
   * an ended game stays ended and its finale is neither undone nor re-run.
   * Each player is then sent `portfolio_changed` and the game a fresh leaderboard.
   */
  async reset(adminId: string, gameId: string, force: boolean): Promise<ResetResult> {
    const { db } = this;
    const { gamePlayers, trades } = schema;
    const [game] = await db.select().from(schema.games).where(eq(schema.games.id, gameId)).limit(1);
    if (!game) return { kind: 'not_found' };

    const tradesRow = await db
      .select({ c: count() })
      .from(trades)
      .innerJoin(gamePlayers, eq(trades.gamePlayerId, gamePlayers.id))
      .where(eq(gamePlayers.gameId, gameId));
    const tradeCount = Number(tradesRow[0]?.c ?? 0);
    if (!force && tradeCount > 0) return { kind: 'has_dependents', executedTrades: tradeCount };

    const resetPlayers = await db.transaction(async (tx) => {
      const playerRows = await tx.select({ id: gamePlayers.id }).from(gamePlayers).where(eq(gamePlayers.gameId, gameId));
      const playerIds = playerRows.map((p) => p.id);
      if (playerIds.length > 0) {
        // Cash rows, then holdings, then trades: the order every order path
        // locks them in, so a reset racing a fill on Postgres waits instead of
        // deadlocking. No foreign key orders these, and the cash write is
        // absolute, so the result does not depend on it.
        await resetGameCash(tx, gameId, Number(game.startingBalance));
        await deleteHoldingsAlongWithOrders(tx, playerIds);
        await tx.delete(trades).where(inArray(trades.gamePlayerId, playerIds));
      }
      await recordAdminAction(tx, {
        adminUserId: adminId,
        action: 'game.reset',
        targetType: 'game',
        targetId: gameId,
        metadata: { wipedTrades: tradeCount, playerCount: playerIds.length, force },
      });
      return playerIds;
    });
    await this.announcer?.announce({ kind: 'adjusted', gamePlayerIds: resetPlayers });
    return { kind: 'reset' };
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
    let seen: GameRecord | undefined = game;
    for (let attempt = 0; attempt < MAX_TRANSITION_ATTEMPTS; attempt++) {
      const next = statusAt(seen, now);
      if (next === seen.status) return next;
      if (await this.transition(seen, next, now)) return next;
      const fresh = await this.readRecord(seen.id);
      // Deleted between the caller's read and now: nothing left to transition.
      if (!fresh) return next;
      seen = fresh;
    }
    throw new Error(`game ${game.id}: status kept changing under ${MAX_TRANSITION_ATTEMPTS} observations`);
  }

  /**
   * Moves every game whose stored status is behind the clock, running each
   * transition's effects — so a game starts and ends on time even when no
   * request observes it. One game's failure is logged and does not stop the
   * rest. Returns how many games were due.
   */
  async sweepStatuses(now = new Date().toISOString()): Promise<number> {
    const { games } = schema;
    // Safe in SQL on both dialects, unlike a text comparison in JS: Postgres
    // casts the untyped parameter to the column's `timestamp` (dropping the
    // `Z`, as it did when the date was written), and on SQLite both sides are
    // ISO text written by `toISOString` or a Zod `datetime()`.
    const due = await this.db
      .select({ id: games.id, startDate: games.startDate, endDate: games.endDate, status: games.status })
      .from(games)
      .where(
        or(
          and(eq(games.status, 'pending'), lte(games.startDate, now)),
          and(eq(games.status, 'active'), lte(games.endDate, now)),
        ),
      );
    // One at a time: an end runs a snapshot per player, and on SQLite each
    // write holds the database lock.
    for (const game of due) {
      try {
        await this.recomputeStatus(game, now);
      } catch (err) {
        this.logger?.error({ err, gameId: game.id }, 'game status sweep failed for one game');
      }
    }
    return due.length;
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

  private async readRecord(gameId: string): Promise<GameRecord | undefined> {
    const { games } = schema;
    const [row] = await this.db
      .select({ id: games.id, startDate: games.startDate, endDate: games.endDate, status: games.status })
      .from(games)
      .where(eq(games.id, gameId))
      .limit(1);
    return row;
  }

  /**
   * The guarded write: `seen.status → next` only if the row still holds
   * `seen.status`, so of any number of concurrent callers exactly one wins.
   * Only the winner runs the effects, after the write (and, when `auditedBy`
   * is given, its audit row) has committed. Returns whether this call won.
   */
  private async transition(seen: GameRecord, next: GameStatus, now: string, auditedBy?: string): Promise<boolean> {
    const { games } = schema;
    const guard = and(eq(games.id, seen.id), eq(games.status, seen.status));
    let won: boolean;
    if (auditedBy === undefined) {
      const rows = await this.db.update(games).set({ status: next }).where(guard).returning({ id: games.id });
      won = rows.length > 0;
    } else {
      won = await this.db.transaction(async (tx) => {
        const rows = await tx.update(games).set({ status: next }).where(guard).returning({ id: games.id });
        if (rows.length === 0) return false;
        await recordAdminAction(tx, {
          adminUserId: auditedBy,
          action: 'game.set_status',
          targetType: 'game',
          targetId: seen.id,
          before: { status: seen.status },
          after: { status: next },
        });
        return true;
      });
    }
    if (won) await this.runTransitionEffects(seen.id, next, now);
    return won;
  }

  private async runTransitionEffects(gameId: string, to: GameStatus, now: string): Promise<void> {
    if (to === 'active') {
      void this.bus.emit({ type: 'game.started', gameId, startedAt: now });
    } else if (to === 'ended') {
      await this.finish(gameId, now);
    }
  }

  /**
   * The end of a game: the one place that runs when a game has just ended and
   * this call won the guarded write. It runs after that write has committed,
   * outside any transaction, in this order: cancel (and announce) open orders, final snapshot,
   * final ranking, day-counter flush, `game.ended`. At most once: a crash before
   * it loses it (the pending-orders tick still cancels the orders).
   */
  private async finish(gameId: string, now: string): Promise<void> {
    const { db, bus } = this;
    // Its own failure: portfolio value already counts what open orders hold,
    // so the ranking is the same either way, and the pending-orders tick
    // cancels whatever is left (cancelOpenOrdersInEndedGames).
    try {
      const { orders, failures } = await cancelOpenOrdersInGame(db, gameId, GAME_ENDED);
      await this.announcer?.announce({ kind: 'cancelled', orders });
      for (const f of failures) {
        this.logger?.error(
          { err: f.error, gameId, tradeId: f.tradeId },
          'cancelling open orders at game end failed for one order; the next pending-orders tick retries',
        );
      }
    } catch (err) {
      this.logger?.error({ err, gameId }, 'cancelling open orders at game end failed; the next pending-orders tick retries');
    }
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
