import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMarketStatusProvider, onSchedule } from '../../../src/providers/market-status/factory.js';
import { MockMarketStatus } from '../../../src/providers/market-status/mock.js';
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
    const status = await onSchedule(createMarketStatusProvider(stocks, 'yahoo'), 5 * MINUTE).getStatus();

    expect(status).toMatchObject({ state: 'POST', source: 'yahoo' });
  });

  it('follows the schedule across a session boundary while the upstream answer is still cached', async () => {
    const provider = onSchedule(createMarketStatusProvider(stocks, 'yahoo'), 5 * MINUTE);
    await provider.getStatus();

    vi.setSystemTime(new Date(TUE_1959.getTime() + MINUTE));
    expect((await provider.getStatus()).state).toBe('CLOSED');

    vi.setSystemTime(new Date(TUE_1959.getTime() + 61 * MINUTE));
    expect((await provider.getStatus()).state).toBe('OVERNIGHT');
  });

  it('answers from the schedule when the probe quote reports no session', async () => {
    stocks.setQuote('SPY', {});

    const status = await onSchedule(createMarketStatusProvider(stocks, 'yahoo'), 5 * MINUTE).getStatus();

    expect(status).toMatchObject({ state: 'POST', source: 'static' });
  });
});

describe('onSchedule — mock', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('serves the session a test set, whatever the clock says', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // Saturday noon ET: closed on the schedule.
    vi.setSystemTime(new Date('2026-12-12T17:00:00Z'));
    const mock = new MockMarketStatus();
    mock.setState('POST');

    const status = await onSchedule(mock, 0).getStatus();

    expect(status).toMatchObject({ state: 'POST', source: 'mock' });
  });
});
