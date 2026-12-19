import type { MarketState, MarketStatusResult } from '@markettrader/shared';
import type { MarketStatusProvider } from './interface.js';

/**
 * {@link MarketStatusProvider} whose session is whatever a test last set
 * (`MARKET_STATUS_PROVIDER=mock`), so the e2e suite can close and reopen the
 * market instead of depending on the wall clock. Starts in `REGULAR`. A
 * session begins when it is set, so a price printed before that is not of it.
 */
export class MockMarketStatus implements MarketStatusProvider {
  private state: MarketState = 'REGULAR';
  private since = new Date();

  setState(state: MarketState): void {
    this.state = state;
    this.since = new Date();
  }

  /** True while the session a test last set is the regular one. */
  isRegularSession(): boolean {
    return this.state === 'REGULAR';
  }

  /** Returns to the `REGULAR` session. */
  reset(): void {
    this.setState('REGULAR');
  }

  async getStatus(): Promise<MarketStatusResult> {
    return {
      state: this.state,
      asOf: new Date().toISOString(),
      sessionStart: this.since.toISOString(),
      source: 'mock',
    };
  }
}
