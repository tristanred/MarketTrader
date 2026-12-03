import type { MarketStatusResult } from '@markettrader/shared';
import { sessionWindowAt } from '../../services/market-calendar.js';
import { StockProviderError } from '../interface.js';
import type { MarketStatusProvider } from './interface.js';

/**
 * Puts the 23/5 clock schedule in front of an upstream {@link MarketStatusProvider}.
 * The schedule answers for the night session and for closed hours, which no
 * upstream reports reliably; inside the 04:00–20:00 ET trading day the upstream
 * decides, so half-days and unscheduled closures still come through. If the
 * upstream fails there, the schedule answers instead of the error.
 */
export class ScheduledMarketStatus implements MarketStatusProvider {
  constructor(
    private readonly inner: MarketStatusProvider,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async getStatus(): Promise<MarketStatusResult> {
    const now = this.now();
    const scheduled: MarketStatusResult = {
      state: sessionWindowAt(now).state,
      asOf: now.toISOString(),
      source: 'static',
    };
    if (scheduled.state === 'OVERNIGHT' || scheduled.state === 'CLOSED') return scheduled;
    try {
      return await this.inner.getStatus();
    } catch (err) {
      if (err instanceof StockProviderError) return scheduled;
      throw err;
    }
  }
}
