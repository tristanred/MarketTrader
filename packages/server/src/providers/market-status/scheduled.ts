import type { MarketState, MarketStatusResult } from '@markettrader/shared';
import { sessionWindowAt } from '../../services/market-calendar.js';
import { StockProviderError } from '../interface.js';
import type { MarketStatusProvider } from './interface.js';

/** Where each state falls in a trading day. `CLOSED` has no place: it is not a stage of the day. */
const DAY_ORDER: Partial<Record<MarketState, number>> = {
  OVERNIGHT: 0,
  PREPRE: 0,
  PRE: 1,
  REGULAR: 2,
  POST: 3,
  POSTPOST: 4,
};

const TRADING_SESSIONS: ReadonlySet<MarketState> = new Set(['OVERNIGHT', 'PRE', 'REGULAR', 'POST']);

/**
 * Puts the 23/5 clock schedule in front of an upstream {@link MarketStatusProvider}.
 * The schedule answers for the night session and for closed hours, which no
 * upstream reports reliably. Inside the 04:00–20:00 ET trading day the upstream
 * decides, so half-days and unscheduled closures still come through — unless it
 * fails, or still reports a session the clock has already ended. Every answer
 * that names a trading session carries the instant the schedule says it began.
 */
export class ScheduledMarketStatus implements MarketStatusProvider {
  constructor(
    private readonly inner: MarketStatusProvider,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async getStatus(): Promise<MarketStatusResult> {
    const now = this.now();
    const window = sessionWindowAt(now);
    const scheduled: MarketStatusResult = {
      state: window.state,
      asOf: now.toISOString(),
      source: 'static',
      ...(window.state !== 'CLOSED' && { sessionStart: window.start.toISOString() }),
    };
    if (scheduled.state === 'OVERNIGHT' || scheduled.state === 'CLOSED') return scheduled;

    let upstream: MarketStatusResult;
    try {
      upstream = await this.inner.getStatus();
    } catch (err) {
      if (err instanceof StockProviderError) return scheduled;
      throw err;
    }
    // A session opens on the clock. The upstream answer is cached and lags a
    // boundary by a minute or two; without this an order placed at 09:30 is
    // checked against PRE and refused for having a regular-session price.
    const upstreamOrder = DAY_ORDER[upstream.state];
    const scheduledOrder = DAY_ORDER[scheduled.state];
    if (upstreamOrder !== undefined && scheduledOrder !== undefined && upstreamOrder < scheduledOrder) {
      return scheduled;
    }
    // No upstream reports when its session began, so the schedule's window
    // start stands in. On a half-day that is the regular open for a session
    // that began at 13:00; the quote's own `priceSession` covers the gap.
    return {
      ...upstream,
      ...(scheduled.sessionStart !== undefined &&
        TRADING_SESSIONS.has(upstream.state) && { sessionStart: scheduled.sessionStart }),
    };
  }
}
