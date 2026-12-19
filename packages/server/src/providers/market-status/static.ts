import type { MarketStatusResult } from '@markettrader/shared';
import { sessionWindowAt } from '../../services/market-calendar.js';
import type { MarketStatusProvider } from './interface.js';

/**
 * Reports the session from the clock alone, using the 23/5 schedule in
 * {@link sessionWindowAt} (night, pre-market, regular, after-hours; closed for
 * the evening pause, weekends and NYSE holidays).
 *
 * Half-day early closes (e.g. day after Thanksgiving) are NOT modeled — operators
 * who need that accuracy should switch to a live source (Alpaca/Yahoo).
 */
export class StaticMarketStatus implements MarketStatusProvider {
  async getStatus(): Promise<MarketStatusResult> {
    const now = new Date();
    const window = sessionWindowAt(now);
    return {
      state: window.state,
      asOf: now.toISOString(),
      source: 'static',
      ...(window.state !== 'CLOSED' && { sessionStart: window.start.toISOString() }),
    };
  }
}
