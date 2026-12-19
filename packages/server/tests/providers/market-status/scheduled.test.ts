import { describe, expect, it } from 'vitest';
import type { MarketState, MarketStatusResult } from '@markettrader/shared';
import { ScheduledMarketStatus } from '../../../src/providers/market-status/scheduled.js';
import type { MarketStatusProvider } from '../../../src/providers/market-status/interface.js';
import { StockProviderError } from '../../../src/providers/index.js';

/** A UTC instant for an ET wall-clock time on a winter (EST, UTC-5) date. */
function est(year: number, monthIdx: number, day: number, h: number, m: number): Date {
  return new Date(Date.UTC(year, monthIdx, day, h + 5, m));
}

class FakeUpstream implements MarketStatusProvider {
  calls = 0;
  constructor(private readonly answer: MarketState | StockProviderError) {}

  async getStatus(): Promise<MarketStatusResult> {
    this.calls += 1;
    if (this.answer instanceof StockProviderError) throw this.answer;
    return { state: this.answer, asOf: '2026-12-08T15:00:00.000Z', source: 'yahoo' };
  }
}

async function statusAt(now: Date, upstream: FakeUpstream): Promise<MarketStatusResult> {
  return new ScheduledMarketStatus(upstream, () => now).getStatus();
}

// Tuesday 2026-12-08, two days after the 23/5 launch.
describe('ScheduledMarketStatus', () => {
  it('answers OVERNIGHT from the schedule without asking upstream', async () => {
    const upstream = new FakeUpstream('POSTPOST');
    const now = est(2026, 11, 8, 22, 0);

    const status = await statusAt(now, upstream);

    expect(status).toEqual({
      state: 'OVERNIGHT',
      asOf: now.toISOString(),
      source: 'static',
      sessionStart: est(2026, 11, 8, 21, 0).toISOString(),
    });
    expect(upstream.calls).toBe(0);
  });

  it('answers CLOSED during the evening pause and at the weekend', async () => {
    const upstream = new FakeUpstream('POST');

    expect((await statusAt(est(2026, 11, 8, 20, 30), upstream)).state).toBe('CLOSED');
    expect((await statusAt(est(2026, 11, 12, 11, 0), upstream)).state).toBe('CLOSED');
    expect(upstream.calls).toBe(0);
  });

  it('lets upstream decide inside the 04:00–20:00 trading day', async () => {
    const status = await statusAt(est(2026, 11, 8, 11, 0), new FakeUpstream('REGULAR'));

    expect(status).toEqual({
      state: 'REGULAR',
      asOf: '2026-12-08T15:00:00.000Z',
      source: 'yahoo',
      sessionStart: est(2026, 11, 8, 9, 30).toISOString(),
    });
  });

  it('keeps an upstream half-day close: POST while the schedule still says REGULAR', async () => {
    expect((await statusAt(est(2026, 11, 8, 13, 5), new FakeUpstream('POST'))).state).toBe('POST');
  });

  it('keeps an unscheduled upstream closure, which has no session start', async () => {
    const status = await statusAt(est(2026, 11, 8, 11, 0), new FakeUpstream('CLOSED'));

    expect(status.state).toBe('CLOSED');
    expect(status.sessionStart).toBeUndefined();
  });

  it('says no session began while the schedule is closed', async () => {
    const status = await statusAt(est(2026, 11, 8, 20, 30), new FakeUpstream('POST'));

    expect(status.sessionStart).toBeUndefined();
  });

  it('opens each session on the clock while upstream still reports the one before', async () => {
    const at = async (h: number, m: number, upstream: MarketState) =>
      statusAt(est(2026, 11, 8, h, m), new FakeUpstream(upstream));

    expect(await at(9, 30, 'PRE')).toMatchObject({ state: 'REGULAR', source: 'static' });
    expect(await at(4, 0, 'PREPRE')).toMatchObject({ state: 'PRE', source: 'static' });
    expect(await at(16, 0, 'REGULAR')).toMatchObject({ state: 'POST', source: 'static' });
  });

  it('keeps an upstream session that ends early: POSTPOST while the schedule says POST', async () => {
    expect((await statusAt(est(2026, 11, 8, 17, 30), new FakeUpstream('POSTPOST'))).state).toBe(
      'POSTPOST',
    );
  });

  it('falls back to the schedule when upstream fails', async () => {
    const down = new FakeUpstream(new StockProviderError('RATE_LIMITED', 'nope'));
    const now = est(2026, 11, 8, 17, 0);

    expect(await statusAt(now, down)).toEqual({
      state: 'POST',
      asOf: now.toISOString(),
      source: 'static',
      sessionStart: est(2026, 11, 8, 16, 0).toISOString(),
    });
  });

  it('does not swallow errors that are not provider failures', async () => {
    const broken: MarketStatusProvider = {
      async getStatus() {
        throw new TypeError('bug');
      },
    };

    await expect(
      new ScheduledMarketStatus(broken, () => est(2026, 11, 8, 11, 0)).getStatus(),
    ).rejects.toBeInstanceOf(TypeError);
  });
});
