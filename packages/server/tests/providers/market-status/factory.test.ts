import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMarketStatusProvider } from '../../../src/providers/market-status/factory.js';
import { MockStockProvider } from '../../helpers/mock-provider.js';

const MINUTE = 60_000;
// Tuesday 2026-12-08 19:59 ET, one minute before after-hours ends.
const TUE_1959 = new Date('2026-12-09T00:59:00Z');

describe('createMarketStatusProvider — yahoo', () => {
  let stocks: MockStockProvider;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TUE_1959);
    stocks = new MockStockProvider();
    stocks.setQuote('SPY', { marketState: 'POST' });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports Yahoo's session inside the trading day", async () => {
    const status = await createMarketStatusProvider(stocks, 5 * MINUTE, 'yahoo').getStatus();

    expect(status).toMatchObject({ state: 'POST', source: 'yahoo' });
  });

  it('follows the schedule across a session boundary while the upstream answer is still cached', async () => {
    const provider = createMarketStatusProvider(stocks, 5 * MINUTE, 'yahoo');
    await provider.getStatus();

    vi.setSystemTime(new Date(TUE_1959.getTime() + MINUTE));
    expect((await provider.getStatus()).state).toBe('CLOSED');

    vi.setSystemTime(new Date(TUE_1959.getTime() + 61 * MINUTE));
    expect((await provider.getStatus()).state).toBe('OVERNIGHT');
  });

  it('answers from the schedule when the probe quote reports no session', async () => {
    stocks.setQuote('SPY', {});

    const status = await createMarketStatusProvider(stocks, 5 * MINUTE, 'yahoo').getStatus();

    expect(status).toMatchObject({ state: 'POST', source: 'static' });
  });
});
