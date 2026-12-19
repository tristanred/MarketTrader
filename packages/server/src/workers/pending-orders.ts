import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../db/index.js';
import type { StockProvider } from '../providers/index.js';
import type { MarketStatusProvider } from '../providers/market-status/index.js';
import {
  type CancelledOrder,
  cancelOpenOrdersInEndedGames,
  EndedGameCursor,
  expireDayOrders,
  sweepOpenOrders,
  SweepRotation,
} from '../services/order-lifecycle.js';
import type { OrderAnnouncer, OrderOutcome } from '../services/order-announcer.js';
import type { GameLifecycle } from '../services/game-lifecycle.js';
import type { ConfigReader } from '../config/runtime-config.js';
import { hasSessionPrice, isTradingOpen, sessionPolicy, type FillOptions } from '../services/trading-hours.js';
import { startIntervalWorker, type IntervalWorker } from './interval-worker.js';
import { meters } from '../observability/telemetry.js';
import type { MarketState } from '@markettrader/shared';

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
 *     on stale data when the market is closed). Outside the regular session
 *     it skips any symbol with no price printed in the open session
 *     ({@link hasSessionPrice}).
 *  3. Hand every outcome to `announcer` in one batch. Its follow-on work (the
 *     leaderboard refresh) is not awaited; the announcer's own close, after the
 *     worker stops, waits for it.
 * `config` is read every tick, so the live extended-hours policy applies at once.
 * The sweep quotes at most `PRICE_POLLER_MAX_SYMBOLS` symbols per tick;
 * `sweepRotation` carries where it stopped to the next tick, as
 * `endedGameCursor` does for the ended-game catch-up (fresh ones per tick when
 * omitted).
 */
export async function runPendingOrdersTick(deps: {
  db: Db;
  provider: StockProvider;
  marketStatusProvider: MarketStatusProvider;
  announcer?: OrderAnnouncer;
  lifecycle: GameLifecycle;
  config: ConfigReader;
  logger?: FastifyBaseLogger;
  sweepRotation?: SweepRotation;
  endedGameCursor?: EndedGameCursor;
}): Promise<void> {
  const { db, provider, marketStatusProvider, announcer, logger } = deps;

  // Step 0: a failed sweep must not block settlement; the next tick retries.
  try {
    await deps.lifecycle.sweepStatuses();
  } catch (err) {
    logger?.error({ err }, 'game status sweep failed');
  }
  // Ending a game cancels its orders, but only once and best-effort; this
  // makes "an ended game holds no open orders" hold whatever was missed.
  let endedGameCancels: CancelledOrder[] = [];
  try {
    const ended = await cancelOpenOrdersInEndedGames(db, undefined, deps.endedGameCursor);
    endedGameCancels = ended.cancelled;
    for (const f of ended.failures) {
      logger?.error({ err: f.error, tradeId: f.tradeId }, 'open order in an ended game could not be cancelled; left open');
    }
  } catch (err) {
    logger?.error({ err }, 'cancelling open orders of ended games failed');
  }

  // Step 1: expire day-TIF orders. Cheap and side-effect-only on the DB.
  let expired: Awaited<ReturnType<typeof expireDayOrders>> = { cancelled: [], failures: [] };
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
  const openState = state != null && isTradingOpen(state, sessionPolicy(deps.config)) ? state : null;
  // Outside regular hours a symbol only fills once it has traded in the open
  // session; until then its rows stay put and the next tick asks again.
  const tickAt = new Date();
  const fill: FillOptions | null = openState && {
    canFill: (quote) => hasSessionPrice(quote, openState, tickAt),
  };

  // Admins and LIMITS_ENABLED=false have no open-order cap, so the symbol set
  // is unbounded without this ceiling (CLAUDE.md, "Bound the poller's fan-out").
  const fanOut = {
    maxSymbols: deps.config.get('PRICE_POLLER_MAX_SYMBOLS'),
    rotation: deps.sweepRotation ?? new SweepRotation(),
  };
  const outcomes = fill ? await sweepOpenOrders(db, provider, fanOut, fill) : [];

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

  for (const o of outcomes) {
    if (o.kind === 'failed') continue;
    // `o.kind` is already the settlement outcome taxonomy (filled / cancelled /
    // triggered), so the metric tracks it directly rather than inventing one.
    meters.pendingOrdersSettled.add(1, { outcome: o.kind });
  }
  for (let i = 0; i < expired.cancelled.length; i++) {
    meters.pendingOrdersSettled.add(1, { outcome: 'expired' });
  }

  if (!announcer) return;

  const announcements: OrderOutcome[] = [{ kind: 'cancelled', orders: endedGameCancels }];
  for (const o of outcomes) {
    if (o.kind === 'filled') {
      announcements.push({ kind: 'filled', result: o.result, origin: 'settler' });
    } else if (o.kind === 'cancelled') {
      announcements.push({ kind: 'cancelled', orders: [{ tradeId: o.tradeId, gamePlayerId: o.gamePlayerId, reason: o.reason }] });
    } else if (o.kind === 'triggered') {
      announcements.push(o);
    }
  }
  announcements.push({ kind: 'cancelled', orders: expired.cancelled });
  // One call, so each game touched gets one leaderboard refresh after all of
  // the tick's events. Its follow-on work is not awaited: a refresh the
  // throttle defers must never hold up the next tick.
  await announcer.announceAll(announcements);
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
  announcer?: OrderAnnouncer;
  lifecycle: GameLifecycle;
  config: ConfigReader;
  logger?: FastifyBaseLogger;
  intervalMs?: number;
}): IntervalWorker {
  const intervalMs = deps.intervalMs ?? (() => deps.config.get('PENDING_ORDERS_TICK_MS'));
  const sweepRotation = new SweepRotation();
  const endedGameCursor = new EndedGameCursor();
  return startIntervalWorker(
    'pending-orders',
    () => runPendingOrdersTick({ ...deps, sweepRotation, endedGameCursor }),
    intervalMs,
    (err) => deps.logger?.error({ err }, 'pending-orders tick failed'),
  );
}
