import { setTimeout as sleep } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { TradeDirection, WorkingOrder } from '@markettrader/shared';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import type { StockProvider } from '../providers/index.js';
import type { EventBus } from '../events/bus.js';
import type { TradeOrigin } from '../events/types.js';
import type { GameClientRegistry } from '../ws/registry.js';
import type { ExecuteTradeResult } from './trade.js';
import { emitTradeEvents } from './trade-emit.js';
import { recordSnapshot } from './portfolio-snapshot.js';

const DEFAULT_LEADERBOARD_THROTTLE_MS = 1_000;
// game_player → (game, user) never changes once written, so entries are never
// stale; the cap only bounds memory across a long-lived process.
const PLAYER_CACHE_MAX = 5_000;

/**
 * A committed order transition, as {@link OrderAnnouncer.announce} takes it.
 * `reason` on a cancel is the order's cancel reason, sent to clients as is.
 */
export type OrderOutcome =
  | { kind: 'placed'; gamePlayerId: string; orders: readonly WorkingOrder[] }
  | { kind: 'filled'; result: ExecuteTradeResult; origin: TradeOrigin }
  | { kind: 'cancelled'; gamePlayerId: string; tradeIds: readonly string[]; reason: string }
  | { kind: 'triggered'; gamePlayerId: string; tradeId: string; triggerPrice: number };

/** What {@link OrderAnnouncer} announces through. Without a registry nothing reaches sockets; without a bus nothing reaches the domain. */
export interface OrderAnnouncerDeps {
  db: Db;
  provider: StockProvider;
  registry?: GameClientRegistry;
  bus?: EventBus;
  logger?: FastifyBaseLogger;
  /** Minimum gap between two leaderboard refreshes of one game. Defaults to 1000. */
  leaderboardThrottleMs?: number;
}

interface Board {
  lastStartedAt: number;
  /** The refresh that will start next; every request made before it starts joins it. */
  queued: Promise<void> | undefined;
  running: Promise<void> | undefined;
}

/**
 * Everything that follows a committed order transition, in one place: the
 * game's socket event, the domain events on the bus, and — after a fill — a
 * snapshot and a `leaderboard_update`, in that order after `trade_executed`.
 *
 * One instance per app, shared by the trade routes, the admin routes and the
 * pending-orders worker, so they share one leaderboard throttle per game. The
 * throttle defers rather than drops: a fill inside the window gets a refresh at
 * its end, so the last fill of a burst is always on the leaderboard.
 */
export class OrderAnnouncer {
  private readonly players = new Map<string, { gameId: string; userId: string }>();
  private readonly boards = new Map<string, Board>();
  private readonly inflight = new Set<Promise<void>>();
  private readonly stopping = new AbortController();
  private readonly throttleMs: number;

  constructor(private readonly deps: OrderAnnouncerDeps) {
    this.throttleMs = deps.leaderboardThrottleMs ?? DEFAULT_LEADERBOARD_THROTTLE_MS;
  }

  /**
   * Announces one outcome. Resolves once its socket event is sent and its bus
   * events are emitted; the follow-on work (holdings events, the leaderboard
   * refresh) carries on behind it — {@link settled} waits for that. Never
   * rejects: a failure is logged at error, because the transition it describes
   * has already committed.
   */
  async announce(outcome: OrderOutcome): Promise<void> {
    try {
      await this.dispatch(outcome);
    } catch (err) {
      this.deps.logger?.error({ err, kind: outcome.kind }, 'announcing an order outcome failed');
    }
  }

  /** Resolves when every follow-on started before the call has finished. */
  async settled(): Promise<void> {
    await Promise.all([...this.inflight]);
  }

  /** Drops leaderboard refreshes still waiting out the throttle, then waits for the rest. */
  async close(): Promise<void> {
    this.stopping.abort();
    await this.settled();
  }

  private async dispatch(outcome: OrderOutcome): Promise<void> {
    const gamePlayerId = outcome.kind === 'filled' ? outcome.result.trade.gamePlayerId : outcome.gamePlayerId;
    const player = await this.playerOf(gamePlayerId);
    // Deleted with its game between the commit and here: nobody is left to tell.
    if (!player) return;
    const { registry } = this.deps;

    switch (outcome.kind) {
      case 'placed':
        for (const order of outcome.orders) {
          registry?.broadcast(player.gameId, { event: 'order_placed', data: { playerId: player.userId, order } });
        }
        return;
      case 'cancelled':
        for (const tradeId of outcome.tradeIds) {
          registry?.broadcast(player.gameId, {
            event: 'order_cancelled',
            data: { playerId: player.userId, tradeId, reason: outcome.reason },
          });
        }
        return;
      case 'triggered':
        registry?.broadcast(player.gameId, {
          event: 'order_triggered',
          data: { playerId: player.userId, tradeId: outcome.tradeId, triggerPrice: outcome.triggerPrice },
        });
        return;
      case 'filled':
        this.announceFill(outcome.result, outcome.origin, player);
        return;
    }
  }

  private announceFill(
    result: ExecuteTradeResult,
    origin: TradeOrigin,
    player: { gameId: string; userId: string },
  ): void {
    const { bus, registry } = this.deps;
    const { trade } = result;
    // Postgres hands numeric columns back as strings whatever the type says.
    const price = Number(trade.price);
    const direction = trade.direction as TradeDirection;
    // The bus logs a throwing handler itself and never rejects.
    void bus?.emit({
      type: 'trade.executed',
      gameId: player.gameId,
      gamePlayerId: trade.gamePlayerId,
      symbol: trade.symbol,
      direction,
      quantity: trade.quantity,
      price,
      tradeId: trade.id,
      executedAt: trade.executedAt,
      origin,
    });
    registry?.broadcast(player.gameId, {
      event: 'trade_executed',
      data: {
        playerId: player.userId,
        symbol: trade.symbol,
        direction,
        quantity: trade.quantity,
        price,
        executedAt: trade.executedAt,
      },
    });
    if (bus) this.track(this.emitHoldings(bus, result, player.gameId));
    this.track(this.refreshLeaderboard(player.gameId));
  }

  private async emitHoldings(bus: EventBus, result: ExecuteTradeResult, gameId: string): Promise<void> {
    const { db, provider } = this.deps;
    const { trade } = result;
    try {
      const [after] = await db
        .select({ cashBalance: schema.gamePlayers.cashBalance })
        .from(schema.gamePlayers)
        .where(eq(schema.gamePlayers.id, trade.gamePlayerId))
        .limit(1);
      await emitTradeEvents({
        bus,
        db,
        provider,
        gameId,
        gamePlayerId: trade.gamePlayerId,
        cashAfter: Number(after?.cashBalance ?? 0),
        symbol: trade.symbol,
        direction: trade.direction,
        quantity: trade.quantity,
        result,
        executedAt: trade.executedAt,
      });
    } catch (err) {
      this.deps.logger?.error({ err }, 'failed to emit trade follow-on events');
    }
  }

  private refreshLeaderboard(gameId: string): Promise<void> {
    let board = this.boards.get(gameId);
    if (!board) {
      board = { lastStartedAt: Number.NEGATIVE_INFINITY, queued: undefined, running: undefined };
      this.boards.set(gameId, board);
    }
    if (board.queued) return board.queued;
    const b = board;
    b.queued = (async () => {
      try {
        // Unconditional, even when nothing runs: the await must yield before
        // `b.queued` is cleared below, or it would clear before it is assigned.
        await b.running;
        const wait = b.lastStartedAt + this.throttleMs - Date.now();
        if (wait > 0) await sleep(wait, undefined, { signal: this.stopping.signal, ref: false });
      } catch {
        // Aborted by close(): the app is going down, and a refresh now would race the database closing.
        b.queued = undefined;
        return;
      }
      b.queued = undefined;
      b.lastStartedAt = Date.now();
      const run = this.runRefresh(gameId);
      b.running = run;
      await run;
      if (b.running === run) b.running = undefined;
    })();
    return b.queued;
  }

  private async runRefresh(gameId: string): Promise<void> {
    try {
      // recordSnapshot computes the leaderboard once and returns it, so the
      // broadcast below costs no second query.
      const entries = await recordSnapshot(this.deps.db, gameId, this.deps.bus);
      this.deps.registry?.broadcast(gameId, { event: 'leaderboard_update', data: entries });
    } catch (err) {
      this.deps.logger?.error({ err, gameId }, 'leaderboard refresh failed');
    }
  }

  private track(work: Promise<void>): void {
    this.inflight.add(work);
    void work.finally(() => this.inflight.delete(work));
  }

  private async playerOf(gamePlayerId: string): Promise<{ gameId: string; userId: string } | null> {
    const cached = this.players.get(gamePlayerId);
    if (cached) return cached;
    const [row] = await this.deps.db
      .select({ gameId: schema.gamePlayers.gameId, userId: schema.gamePlayers.userId })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.id, gamePlayerId))
      .limit(1);
    if (!row) return null;
    if (this.players.size >= PLAYER_CACHE_MAX) {
      const oldest = this.players.keys().next().value;
      if (oldest !== undefined) this.players.delete(oldest);
    }
    this.players.set(gamePlayerId, row);
    return row;
  }
}
