import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import type { StockProvider } from '../providers/index.js';
import type { MarketStatusProvider } from '../providers/market-status/index.js';
import { settlePendingTrades } from '../services/pending-trade.js';
import { evaluateTriggers, expireDayOrders } from '../services/working-order.js';
import type { OrderAnnouncer } from '../services/order-announcer.js';
import type { ConfigReader } from '../config/runtime-config.js';
import { isTradingOpen } from '../services/trading-hours.js';
import { startIntervalWorker, type IntervalWorker } from './interval-worker.js';
import { meters } from '../observability/telemetry.js';
import type { MarketState } from '@markettrader/shared';

/**
 * One tick of the pending-orders worker. Does, in order:
 *  1. Expire day-TIF orders whose `expiresAt` has passed (always; not gated on
 *     market state — a day order that died overnight should be cancelled at
 *     the next tick regardless of whether the market is currently open).
 *  2. Settle market-hours pending orders (existing behaviour; gated on market open).
 *  3. Evaluate triggers for resting limit/stop/bracket orders (gated on market
 *     open — we don't fire stops on stale data when the market is closed).
 *  4. Hand every outcome to `announcer`, and wait for its follow-on work, so
 *     a stopped worker leaves no snapshot write behind it.
 * `config` is read every tick, so the live extended-hours policy applies at once.
 */
export async function runPendingOrdersTick(deps: {
  db: Db;
  provider: StockProvider;
  marketStatusProvider: MarketStatusProvider;
  announcer?: OrderAnnouncer;
  config: ConfigReader;
  logger?: FastifyBaseLogger;
}): Promise<void> {
  const { db, provider, marketStatusProvider, announcer, logger } = deps;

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

  const settleOutcomes = marketOpen ? await settlePendingTrades(db, provider) : [];
  const triggerOutcomes = marketOpen ? await evaluateTriggers(db, provider) : [];

  // Before the early return below: an order that cannot settle or fill must
  // be reported even when nothing is listening for broadcasts.
  for (const o of settleOutcomes) {
    if (o.kind === 'failed') {
      logger?.error({ err: o.error, tradeId: o.pendingId }, 'pending order failed to settle; left pending');
    } else {
      meters.pendingOrdersSettled.add(1, { outcome: o.kind === 'executed' ? 'filled' : 'cancelled' });
    }
  }
  for (const o of triggerOutcomes) {
    if (o.kind === 'failed') {
      logger?.error({ err: o.error, tradeId: o.tradeId }, 'working order failed to fill; left working');
    } else {
      // `o.kind` is already the settlement outcome taxonomy (filled / cancelled /
      // triggered), so the metric tracks it directly rather than inventing one.
      meters.pendingOrdersSettled.add(1, { outcome: o.kind });
    }
  }
  for (let i = 0; i < expired.cancelledIds.length; i++) {
    meters.pendingOrdersSettled.add(1, { outcome: 'expired' });
  }

  if (!announcer) return;

  for (const o of settleOutcomes) {
    if (o.kind === 'executed') {
      await announcer.announce({ kind: 'filled', result: o.result, origin: 'settler' });
    } else if (o.kind === 'cancelled') {
      await announcer.announce({
        kind: 'cancelled',
        gamePlayerId: o.gamePlayerId,
        tradeIds: [o.pendingId],
        reason: o.reason,
      });
    }
  }

  for (const o of triggerOutcomes) {
    if (o.kind === 'filled') {
      await announcer.announce({ kind: 'filled', result: o.result, origin: 'settler' });
    } else if (o.kind === 'cancelled') {
      await announcer.announce({
        kind: 'cancelled',
        gamePlayerId: o.gamePlayerId,
        tradeIds: [o.tradeId],
        reason: o.reason,
      });
    } else if (o.kind === 'triggered') {
      await announcer.announce(o);
    }
  }

  for (const tradeId of expired.cancelledIds) {
    // expireDayOrders reports ids only; small N — the rows cancelled this tick.
    const [t] = await db
      .select({ gamePlayerId: schema.trades.gamePlayerId })
      .from(schema.trades)
      .where(eq(schema.trades.id, tradeId))
      .limit(1);
    if (!t) continue;
    await announcer.announce({
      kind: 'cancelled',
      gamePlayerId: t.gamePlayerId,
      tradeIds: [tradeId],
      reason: 'TIF_EXPIRED',
    });
  }

  await announcer.settled();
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
  config: ConfigReader;
  logger?: FastifyBaseLogger;
  intervalMs?: number;
}): IntervalWorker {
  const intervalMs = deps.intervalMs ?? (() => deps.config.get('PENDING_ORDERS_TICK_MS'));
  return startIntervalWorker(
    'pending-orders',
    () => runPendingOrdersTick(deps),
    intervalMs,
    (err) => deps.logger?.error({ err }, 'pending-orders tick failed'),
  );
}
