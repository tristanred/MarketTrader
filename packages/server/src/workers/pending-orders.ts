import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import type { StockProvider } from '../providers/index.js';
import type { MarketStatusProvider } from '../providers/market-status/index.js';
import {
  cancelOpenOrdersInEndedGames,
  expireDayOrders,
  sweepOpenOrders,
  SweepRotation,
} from '../services/order-lifecycle.js';
import { recordSnapshot } from '../services/portfolio-snapshot.js';
import { emitTradeEvents } from '../services/trade-emit.js';
import type { GameClientRegistry } from '../ws/registry.js';
import type { EventBus } from '../events/bus.js';
import type { GameLifecycle } from '../services/game-lifecycle.js';
import type { ConfigReader } from '../config/runtime-config.js';
import { isTradingOpen } from '../services/trading-hours.js';
import { startIntervalWorker, type IntervalWorker } from './interval-worker.js';
import { meters } from '../observability/telemetry.js';
import type { MarketState, TradeDirection } from '@markettrader/shared';

/**
 * One tick of the pending-orders worker. Does, in order:
 *  0. Sweep game statuses through `lifecycle`, so a game past its end date is
 *     `ended` (and its end-of-game effects have run) before steps 2–3 trust
 *     `games.status`, whether or not any request has observed it. Then cancel
 *     any order still open in an ended game ({@link cancelOpenOrdersInEndedGames}).
 *  1. Expire day-TIF orders whose `expiresAt` has passed (always; not gated on
 *     market state — a day order that died overnight should be cancelled at
 *     the next tick regardless of whether the market is currently open).
 *  2. Sweep open orders ({@link sweepOpenOrders}): settle pending orders, then
 *     fill triggered working ones (gated on market open — we don't fire stops
 *     on stale data when the market is closed).
 *  3. Broadcast `trade_executed`, `order_cancelled`, `order_triggered` events
 *     and a per-game `leaderboard_update`.
 * `config` is read every tick, so the live extended-hours policy applies at once.
 * The sweep quotes at most `PRICE_POLLER_MAX_SYMBOLS` symbols per tick;
 * `sweepRotation` carries where it stopped to the next tick (a fresh one per
 * tick when omitted).
 */
export async function runPendingOrdersTick(deps: {
  db: Db;
  provider: StockProvider;
  marketStatusProvider: MarketStatusProvider;
  registry?: GameClientRegistry;
  bus?: EventBus;
  lifecycle: GameLifecycle;
  config: ConfigReader;
  logger?: FastifyBaseLogger;
  sweepRotation?: SweepRotation;
}): Promise<void> {
  const { db, provider, marketStatusProvider, registry, bus, logger } = deps;
  const { gamePlayers } = schema;

  // Step 0: a failed sweep must not block settlement; the next tick retries.
  try {
    await deps.lifecycle.sweepStatuses();
  } catch (err) {
    logger?.error({ err }, 'game status sweep failed');
  }
  // Ending a game cancels its orders, but only once and best-effort; this
  // makes "an ended game holds no open orders" hold whatever was missed.
  try {
    const ended = await cancelOpenOrdersInEndedGames(db);
    for (const f of ended.failures) {
      logger?.error({ err: f.error, tradeId: f.tradeId }, 'open order in an ended game could not be cancelled; left open');
    }
  } catch (err) {
    logger?.error({ err }, 'cancelling open orders of ended games failed');
  }

  // Step 1: expire day-TIF orders. Cheap and side-effect-only on the DB.
  let expired: Awaited<ReturnType<typeof expireDayOrders>> = { cancelledIds: [], failures: [] };
  try {
    expired = await expireDayOrders(db);
  } catch (err) {
    // A failed expiry must not block settlement.
    logger?.error({ err }, 'expiring day orders failed');
  }
  for (const f of expired.failures) {
    logger?.error({ err: f.error, tradeId: f.tradeId }, 'expired order could not be cancelled; left open');
  }

  let state: MarketState | null = null;
  try {
    state = (await marketStatusProvider.getStatus()).state;
  } catch {
    // If we can't determine market state, fall through to "closed" semantics
    // for steps 2 and 3 — better than firing stops on stale data.
  }
  const marketOpen =
    state != null && isTradingOpen(state, deps.config.get('MARKET_HOURS_INCLUDE_EXTENDED'));

  // Admins and LIMITS_ENABLED=false have no open-order cap, so the symbol set
  // is unbounded without this ceiling (CLAUDE.md, "Bound the poller's fan-out").
  const fanOut = {
    maxSymbols: deps.config.get('PRICE_POLLER_MAX_SYMBOLS'),
    rotation: deps.sweepRotation ?? new SweepRotation(),
  };
  const outcomes = marketOpen ? await sweepOpenOrders(db, provider, fanOut) : [];
  // The sweep reports every pending order before every working one, and the
  // two are announced differently: a settle is neither metered nor announced
  // when it cancels.
  const settleOutcomes = outcomes.filter((o) => o.stage === 'pending');
  const triggerOutcomes = outcomes.filter((o) => o.stage === 'working');

  // Before the early return below: an order that cannot settle or fill must
  // be reported even when nothing is listening for broadcasts.
  for (const o of outcomes) {
    if (o.kind !== 'failed') continue;
    const message =
      o.stage === 'pending'
        ? 'pending order failed to settle; left pending'
        : 'working order failed to fill; left working';
    logger?.error({ err: o.error, tradeId: o.tradeId }, message);
  }

  if (!registry && !bus) return;

  const gameIdsTouched = new Set<string>();
  const playerCache = new Map<string, { gameId: string; userId: string }>();
  async function resolvePlayer(gamePlayerId: string) {
    const cached = playerCache.get(gamePlayerId);
    if (cached) return cached;
    const [row] = await db
      .select({ gameId: gamePlayers.gameId, userId: gamePlayers.userId })
      .from(gamePlayers)
      .where(eq(gamePlayers.id, gamePlayerId))
      .limit(1);
    if (!row) return null;
    playerCache.set(gamePlayerId, row);
    return row;
  }

  // Broadcasts: settled market-pending fills.
  for (const o of settleOutcomes) {
    if (o.kind !== 'filled') continue;
    const player = await resolvePlayer(o.trade.gamePlayerId);
    if (!player) continue;
    gameIdsTouched.add(player.gameId);
    registry?.broadcast(player.gameId, {
      event: 'trade_executed',
      data: {
        playerId: player.userId,
        symbol: o.trade.symbol,
        direction: o.trade.direction as TradeDirection,
        quantity: o.trade.quantity,
        price: o.trade.price,
        executedAt: o.trade.executedAt,
      },
    });
    if (bus) {
      void bus.emit({
        type: 'trade.executed',
        gameId: player.gameId,
        gamePlayerId: o.trade.gamePlayerId,
        symbol: o.trade.symbol,
        direction: o.trade.direction as 'buy' | 'sell',
        quantity: o.trade.quantity,
        price: o.trade.price,
        tradeId: o.trade.id,
        executedAt: o.trade.executedAt,
        origin: 'settler',
      });
      const [updated] = await db
        .select({ cashBalance: gamePlayers.cashBalance })
        .from(gamePlayers)
        .where(eq(gamePlayers.id, o.trade.gamePlayerId))
        .limit(1);
      void emitTradeEvents({
        bus,
        db,
        provider,
        gameId: player.gameId,
        gamePlayerId: o.trade.gamePlayerId,
        cashAfter: Number(updated?.cashBalance ?? 0),
        symbol: o.trade.symbol,
        direction: o.trade.direction as 'buy' | 'sell',
        quantity: o.trade.quantity,
        result: o.result,
        executedAt: o.trade.executedAt,
      }).catch((err) => {
        logger?.error({ err }, 'failed to emit trade follow-on events (settle)');
      });
    }
  }

  // Broadcasts: trigger evaluator outcomes (limit/stop fills, OCO cancels, stop_limit triggers).
  for (const o of triggerOutcomes) {
    if (o.kind === 'failed') continue;
    // `o.kind` is already the settlement outcome taxonomy (filled / cancelled /
    // triggered), so the metric tracks it directly rather than inventing one.
    meters.pendingOrdersSettled.add(1, { outcome: o.kind });

    const player = await resolvePlayer(o.gamePlayerId);
    if (!player) continue;
    gameIdsTouched.add(player.gameId);

    if (o.kind === 'filled') {
      registry?.broadcast(player.gameId, {
        event: 'trade_executed',
        data: {
          playerId: player.userId,
          symbol: o.trade.symbol,
          direction: o.trade.direction as TradeDirection,
          quantity: o.trade.quantity,
          price: o.trade.price,
          executedAt: o.trade.executedAt,
        },
      });
      if (bus) {
        void bus.emit({
          type: 'trade.executed',
          gameId: player.gameId,
          gamePlayerId: o.row.gamePlayerId,
          symbol: o.trade.symbol,
          direction: o.trade.direction as 'buy' | 'sell',
          quantity: o.trade.quantity,
          price: o.trade.price,
          tradeId: o.trade.id,
          executedAt: o.trade.executedAt,
          origin: 'settler',
        });
        const [updated] = await db
          .select({ cashBalance: gamePlayers.cashBalance })
          .from(gamePlayers)
          .where(eq(gamePlayers.id, o.row.gamePlayerId))
          .limit(1);
        void emitTradeEvents({
          bus,
          db,
          provider,
          gameId: player.gameId,
          gamePlayerId: o.row.gamePlayerId,
          cashAfter: Number(updated?.cashBalance ?? 0),
          symbol: o.trade.symbol,
          direction: o.trade.direction as 'buy' | 'sell',
          quantity: o.trade.quantity,
          result: o.result,
          executedAt: o.trade.executedAt,
        }).catch((err) => {
          logger?.error({ err }, 'failed to emit trade follow-on events (trigger)');
        });
      }
    } else if (o.kind === 'cancelled') {
      registry?.broadcast(player.gameId, {
        event: 'order_cancelled',
        data: { playerId: player.userId, tradeId: o.tradeId, reason: o.reason },
      });
    } else {
      registry?.broadcast(player.gameId, {
        event: 'order_triggered',
        data: {
          playerId: player.userId,
          tradeId: o.tradeId,
          triggerPrice: o.triggerPrice,
        },
      });
    }
  }

  // Broadcasts: TIF expiry cancellations.
  for (const tradeId of expired.cancelledIds) {
    meters.pendingOrdersSettled.add(1, { outcome: 'expired' });
    // Look up the player by trade id (small N — only the rows we cancelled this tick).
    const [t] = await db
      .select({ gamePlayerId: schema.trades.gamePlayerId })
      .from(schema.trades)
      .where(eq(schema.trades.id, tradeId))
      .limit(1);
    if (!t) continue;
    const player = await resolvePlayer(t.gamePlayerId);
    if (!player) continue;
    gameIdsTouched.add(player.gameId);
    registry?.broadcast(player.gameId, {
      event: 'order_cancelled',
      data: { playerId: player.userId, tradeId, reason: 'TIF_EXPIRED' },
    });
  }

  // One leaderboard refresh per touched game. recordSnapshot internally calls
  // computeLeaderboard and writes a portfolio_snapshots row per player, so the
  // chart sees a fresh point at every settle without a second leaderboard query.
  for (const gameId of gameIdsTouched) {
    try {
      const entries = await recordSnapshot(db, gameId, bus);
      registry?.broadcast(gameId, { event: 'leaderboard_update', data: entries });
    } catch {
      // Swallow — a failed leaderboard broadcast must not affect settlement.
    }
  }
}

/**
 * Starts the pending-orders settlement loop. Returns an {@link IntervalWorker}
 * whose `stop()` awaits any in-flight tick so settlement writes can't race
 * `closeDb()` on shutdown. Re-entrancy is guarded: if a tick is still running
 * when the next interval fires, the new tick is skipped.
 */
export function startPendingOrdersWorker(deps: {
  db: Db;
  provider: StockProvider;
  marketStatusProvider: MarketStatusProvider;
  registry?: GameClientRegistry;
  bus?: EventBus;
  lifecycle: GameLifecycle;
  config: ConfigReader;
  logger?: FastifyBaseLogger;
  intervalMs?: number;
}): IntervalWorker {
  const intervalMs = deps.intervalMs ?? (() => deps.config.get('PENDING_ORDERS_TICK_MS'));
  const sweepRotation = new SweepRotation();
  return startIntervalWorker(
    'pending-orders',
    () => runPendingOrdersTick({ ...deps, sweepRotation }),
    intervalMs,
    (err) => deps.logger?.error({ err }, 'pending-orders tick failed'),
  );
}
