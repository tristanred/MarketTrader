import type { MarketStatusResult } from '@markettrader/shared';
import type { StockProvider } from '../interface.js';
import { StockProviderError } from '../interface.js';
import type { MarketStatusProvider } from './interface.js';

const PROBE_SYMBOL = 'SPY';

/**
 * {@link MarketStatusProvider} that piggybacks on the configured Yahoo-backed
 * {@link StockProvider}. Calls `getQuote('SPY')` and forwards the upstream
 * `marketState`. Because the inner StockProvider is already wrapped in the
 * cache + rate-limit decorators, this adds at most one Yahoo call per cache
 * miss — typically zero, since SPY is usually already a held symbol.
 *
 * @throws {StockProviderError} `PROVIDER_ERROR` when the quote cannot say which
 *   session is running now: it carries no `marketState` (a value Yahoo added
 *   that we do not know, or a provider that reports none), or it is a stale
 *   cache row whose state dates from an earlier fetch. `ScheduledMarketStatus`
 *   answers from the clock schedule in that case.
 */
export class YahooMarketStatus implements MarketStatusProvider {
  constructor(private readonly inner: StockProvider) {}

  async getStatus(): Promise<MarketStatusResult> {
    const quote = await this.inner.getQuote(PROBE_SYMBOL);
    if (quote.marketState === undefined || quote.stale) {
      throw new StockProviderError(
        'PROVIDER_ERROR',
        `${PROBE_SYMBOL} quote does not report the current market session`,
      );
    }
    return {
      state: quote.marketState,
      asOf: quote.fetchedAt,
      source: 'yahoo',
    };
  }
}
