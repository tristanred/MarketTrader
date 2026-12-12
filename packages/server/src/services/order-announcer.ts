import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { PendingTrade, TradeDirection, WorkingOrder } from '@markettrader/shared';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import type { StockProvider } from '../providers/index.js';
import type { EventBus } from '../events/bus.js';
import type { TradeOrigin } from '../events/types.js';
import type { GameClientRegistry } from '../ws/registry.js';
import { WS_POLICY_CLOSE_CODE } from '../ws/close-codes.js';
import type { ExecuteTradeResult } from './trade.js';
import type { CancelledOrder } from './order-lifecycle.js';
import { emitTradeEvents } from './trade-emit.js';
import { recordSnapshot } from './portfolio-snapshot.js';
import { computeLeaderboard } from './leaderboard.js';

const DEFAULT_LEADERBOARD_THROTTLE_MS = 1_000;
// game_player → (game, user) never changes once written, so entries are never
// stale; the cap only bounds memory across a long-lived process.
const PLAYER_CACHE_MAX = 5_000;

/**
 * A committed order transition, or an admin change to players' accounts, as
 * {@link OrderAnnouncer.announce} takes it. Each cancelled order carries the
 * reason stored on its row, sent to clients as is. `adjusted` names players by
 * gamePlayerId; `removed` names one whose row is already gone.
 */
export type OrderOutcome =
  | { kind: 'placed'; gamePlayerId: string; orders: readonly (WorkingOrder | PendingTrade)[] }
  | { kind: 'filled'; result: ExecuteTradeResult; origin: TradeOrigin }
  | { kind: 'cancelled'; orders: readonly CancelledOrder[] }
  | { kind: 'triggered'; gamePlayerId: string; tradeId: string; triggerPrice: number }
  | { kind: 'adjusted'; gamePlayerIds: readonly string[] }
  | { kind: 'removed'; gameId: string; userId: string };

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

/**
 * One game's throttle. At most one refresh runs at a time and at most one is
 * owed; `timer` is the deferred refresh, or, when nothing is owed, the moment
 * the game's window ends and its board is dropped.
 */
interface Board {
  lastStartedAt: number;
  running: boolean;
  owed: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Everything that follows a committed order transition, in one place: the
 * socket event, the domain events on the bus, and — after a fill — a snapshot
 * and a `leaderboard_update`, in that order after `trade_executed`. An admin
 * adjustment sends `portfolio_changed`, then the same refresh. Order events,
 * `trade_executed` and `portfolio_changed` go only to the sockets of the
 * player concerned; `leaderboard_update` goes to the whole game.
 *
 * One instance per app, shared by the trade routes, the admin routes and the
 * pending-orders worker, so they share one leaderboard throttle per game. The
 * throttle defers rather than drops: a fill inside the window gets a refresh at
 * its end, so the last fill of a burst is always on the leaderboard. A
 * deferred refresh is a timer, never something a caller waits on. A refresh
 * records a snapshot only in an active game; otherwise it only broadcasts.
 */
export class OrderAnnouncer {
  private readonly players = new Map<string, { gameId: string; userId: string }>();
  private readonly boards = new Map<string, Board>();
  private readonly inflight = new Set<Promise<void>>();
  private closed = false;
  private readonly throttleMs: number;

  constructor(private readonly deps: OrderAnnouncerDeps) {
    this.throttleMs = deps.leaderboardThrottleMs ?? DEFAULT_LEADERBOARD_THROTTLE_MS;
  }

  /** {@link announceAll} for one outcome. */
  async announce(outcome: OrderOutcome): Promise<void> {
    await this.announceAll([outcome]);
  }

  /**
   * Announces outcomes in order, then asks for one leaderboard refresh per game
   * a fill or an adjustment touched. Resolves once their socket and bus events are out; the
   * follow-on work (holdings events, the refresh) carries on behind it —
   * {@link settled} waits for what has started. Never rejects: a failure is
   * logged at error, because the transition it describes has already committed.
   */
  async announceAll(outcomes: readonly OrderOutcome[]): Promise<void> {
    const touched = new Set<string>();
    for (const outcome of outcomes) {
      try {
        await this.dispatch(outcome, touched);
      } catch (err) {
        this.deps.logger?.error({ err, kind: outcome.kind }, 'announcing an order outcome failed');
      }
    }
    for (const gameId of touched) this.requestRefresh(gameId);
  }

  /** Resolves when every follow-on started before the call has finished; a deferred refresh has not started. */
  async settled(): Promise<void> {
    await Promise.all([...this.inflight]);
  }

  /** Drops deferred leaderboard refreshes, refuses new ones, and waits for the work in flight. */
  async close(): Promise<void> {
    this.closed = true;
    for (const board of this.boards.values()) clearTimeout(board.timer);
    this.boards.clear();
    await this.settled();
  }

  private async dispatch(outcome: OrderOutcome, touched: Set<string>): Promise<void> {
    const { registry } = this.deps;
    if (outcome.kind === 'cancelled') {
      for (const order of outcome.orders) {
        const player = await this.playerOf(order.gamePlayerId);
        if (!player) continue;
        registry?.sendToPlayer(player.gameId, player.userId, {
          event: 'order_cancelled',
          data: { playerId: player.userId, tradeId: order.tradeId, reason: order.reason },
        });
      }
      return;
    }
    if (outcome.kind === 'removed') {
      this.announceAdjusted(outcome, touched);
      // Their membership is gone, so their sockets for the game are closed as
      // the revalidation sweep would close them — here, before the refresh
      // below, so they never hear the game's next leaderboard.
      registry?.closePlayer(outcome.gameId, outcome.userId, WS_POLICY_CLOSE_CODE, 'Authorization revoked');
      return;
    }
    if (outcome.kind === 'adjusted') {
      for (const gamePlayerId of outcome.gamePlayerIds) {
        const player = await this.playerOf(gamePlayerId);
        if (player) this.announceAdjusted(player, touched);
      }
      return;
    }
    const gamePlayerId = outcome.kind === 'filled' ? outcome.result.trade.gamePlayerId : outcome.gamePlayerId;
    const player = await this.playerOf(gamePlayerId);
    // Deleted with its game between the commit and here: nobody is left to tell.
    if (!player) return;

    switch (outcome.kind) {
      case 'placed':
        for (const order of outcome.orders) {
          registry?.sendToPlayer(player.gameId, player.userId, { event: 'order_placed', data: { playerId: player.userId, order } });
        }
        return;
      case 'triggered':
        registry?.sendToPlayer(player.gameId, player.userId, {
          event: 'order_triggered',
          data: { playerId: player.userId, tradeId: outcome.tradeId, triggerPrice: outcome.triggerPrice },
        });
        return;
      case 'filled':
        this.announceFill(outcome.result, outcome.origin, player);
        touched.add(player.gameId);
        return;
    }
  }

  private announceAdjusted(player: { gameId: string; userId: string }, touched: Set<string>): void {
    this.deps.registry?.sendToPlayer(player.gameId, player.userId, {
      event: 'portfolio_changed',
      data: { playerId: player.userId },
    });
    touched.add(player.gameId);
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
    // A player's trades are as private as their orders (no route shows one to
    // another player); the others hear the fill only as the leaderboard it moves.
    registry?.sendToPlayer(player.gameId, player.userId, {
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

  /** Refreshes now when the game's window allows it, else owes one refresh at the window's end. */
  private requestRefresh(gameId: string): void {
    if (this.closed) return;
    let board = this.boards.get(gameId);
    if (!board) {
      board = { lastStartedAt: Number.NEGATIVE_INFINITY, running: false, owed: false, timer: undefined };
      this.boards.set(gameId, board);
    }
    board.owed = true;
    // A running refresh may have read the standings before this fill committed;
    // its end re-schedules what is owed.
    if (board.running) return;
    clearTimeout(board.timer);
    board.timer = undefined;
    const wait = board.lastStartedAt + this.throttleMs - Date.now();
    if (wait <= 0) {
      this.startRefresh(gameId, board);
      return;
    }
    const b = board;
    b.timer = setTimeout(() => {
      b.timer = undefined;
      this.startRefresh(gameId, b);
    }, wait);
    b.timer.unref?.();
  }

  private startRefresh(gameId: string, board: Board): void {
    board.owed = false;
    board.running = true;
    board.lastStartedAt = Date.now();
    this.track(
      this.runRefresh(gameId).finally(() => {
        board.running = false;
        if (this.closed || this.boards.get(gameId) !== board) return;
        if (board.owed) {
          board.owed = false;
          this.requestRefresh(gameId);
          return;
        }
        // Nothing owed: keep the board only while its window still throttles.
        const left = board.lastStartedAt + this.throttleMs - Date.now();
        if (left <= 0) {
          this.boards.delete(gameId);
          return;
        }
        board.timer = setTimeout(() => {
          if (this.boards.get(gameId) === board && !board.running && !board.owed) this.boards.delete(gameId);
        }, left);
        board.timer.unref?.();
      }),
    );
  }

  private async runRefresh(gameId: string): Promise<void> {
    const { db, bus, registry } = this.deps;
    try {
      const [game] = await db
        .select({ status: schema.games.status })
        .from(schema.games)
        .where(eq(schema.games.id, gameId))
        .limit(1);
      if (!game) return;
      // Snapshots belong to active games, as in the snapshot worker: an admin
      // edit after the end must not add a post-finale point or re-run the
      // day-counter and rank stats a snapshot drives. recordSnapshot computes
      // the leaderboard once and returns it, so the broadcast costs no second query.
      const entries = game.status === 'active'
        ? await recordSnapshot(db, gameId, bus)
        : await computeLeaderboard(db, gameId);
      registry?.broadcast(gameId, { event: 'leaderboard_update', data: entries });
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
