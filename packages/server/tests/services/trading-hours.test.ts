import { describe, it, expect } from 'vitest';
import {
  hasSessionPrice,
  isTradingOpen,
  sessionPolicy,
} from '../../src/services/trading-hours.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';

/** A UTC instant for an ET wall-clock time on a winter (EST, UTC-5) date. */
function est(year: number, monthIdx: number, day: number, h: number, m: number): Date {
  return new Date(Date.UTC(year, monthIdx, day, h + 5, m));
}
const iso = (d: Date) => d.toISOString();

// Tuesday 2026-12-08, two days after the 23/5 launch.
const TUE_1800 = est(2026, 11, 8, 18, 0);
const TUE_2200 = est(2026, 11, 8, 22, 0);

describe('isTradingOpen', () => {
  const REGULAR_ONLY = { includeExtended: false, includeOvernight: false };
  const EXTENDED = { includeExtended: true, includeOvernight: false };
  const ALL = { includeExtended: true, includeOvernight: true };

  it('always counts the regular session', () => {
    expect(isTradingOpen('REGULAR', REGULAR_ONLY)).toBe(true);
  });

  it('counts pre-market and after-hours only with extended hours', () => {
    expect(isTradingOpen('PRE', REGULAR_ONLY)).toBe(false);
    expect(isTradingOpen('POST', REGULAR_ONLY)).toBe(false);
    expect(isTradingOpen('PRE', EXTENDED)).toBe(true);
    expect(isTradingOpen('POST', EXTENDED)).toBe(true);
  });

  it('counts the night session only when both options are on', () => {
    expect(isTradingOpen('OVERNIGHT', EXTENDED)).toBe(false);
    expect(isTradingOpen('OVERNIGHT', ALL)).toBe(true);
    expect(isTradingOpen('OVERNIGHT', { includeExtended: false, includeOvernight: true })).toBe(
      false,
    );
  });

  it("never counts closed, nor Yahoo's own night states", () => {
    for (const state of ['CLOSED', 'PREPRE', 'POSTPOST'] as const) {
      expect(isTradingOpen(state, ALL)).toBe(false);
    }
  });
});

describe('sessionPolicy', () => {
  it('reads both options from the live config', () => {
    const config = RuntimeConfig.fromEnvironment({
      MARKET_HOURS_INCLUDE_EXTENDED: true,
      MARKET_HOURS_INCLUDE_OVERNIGHT: true,
    });
    expect(sessionPolicy(config)).toEqual({ includeExtended: true, includeOvernight: true });

    config.set('MARKET_HOURS_INCLUDE_OVERNIGHT', false);
    expect(sessionPolicy(config)).toEqual({ includeExtended: true, includeOvernight: false });
  });

  it('leaves night trading off by default', () => {
    expect(sessionPolicy(RuntimeConfig.fromEnvironment()).includeOvernight).toBe(false);
  });
});

describe('hasSessionPrice', () => {
  it('accepts any quote during the regular session', () => {
    expect(hasSessionPrice({}, 'REGULAR', est(2026, 11, 8, 11, 0))).toBe(true);
  });

  it('accepts a price printed in the current after-hours session', () => {
    const quote = { priceAt: iso(est(2026, 11, 8, 17, 30)), priceSession: 'POST' as const };
    expect(hasSessionPrice(quote, 'POST', TUE_1800)).toBe(true);
  });

  it('refuses the regular close even though it is stamped after 16:00', () => {
    const quote = { priceAt: iso(est(2026, 11, 8, 16, 4)), priceSession: 'REGULAR' as const };
    expect(hasSessionPrice(quote, 'POST', TUE_1800)).toBe(false);
  });

  it("refuses yesterday's after-hours print", () => {
    const quote = { priceAt: iso(est(2026, 11, 7, 19, 59)), priceSession: 'POST' as const };
    expect(hasSessionPrice(quote, 'POST', TUE_1800)).toBe(false);
  });

  it('refuses a quote that does not say when its price was printed', () => {
    expect(hasSessionPrice({ priceSession: 'POST' }, 'POST', TUE_1800)).toBe(false);
    expect(hasSessionPrice({}, 'POST', TUE_1800)).toBe(false);
  });

  it('goes by the print time alone when the provider names no session', () => {
    expect(hasSessionPrice({ priceAt: iso(est(2026, 11, 8, 17, 30)) }, 'POST', TUE_1800)).toBe(true);
    expect(hasSessionPrice({ priceAt: iso(est(2026, 11, 8, 15, 30)) }, 'POST', TUE_1800)).toBe(false);
  });

  it('accepts a night print during the night session, not the 19:59 after-hours print', () => {
    const night = { priceAt: iso(est(2026, 11, 8, 21, 30)), priceSession: 'OVERNIGHT' as const };
    const evening = { priceAt: iso(est(2026, 11, 8, 19, 59)), priceSession: 'POST' as const };
    expect(hasSessionPrice(night, 'OVERNIGHT', TUE_2200)).toBe(true);
    expect(hasSessionPrice(evening, 'OVERNIGHT', TUE_2200)).toBe(false);
  });

  it('refuses when the schedule has no session open, whatever the reported state', () => {
    const saturday = est(2026, 11, 12, 8, 0);
    const quote = { priceAt: iso(est(2026, 11, 12, 7, 30)), priceSession: 'PRE' as const };
    expect(hasSessionPrice(quote, 'PRE', saturday)).toBe(false);
  });

  it('on a half-day, takes an after-hours print but not the early close', () => {
    // Upstream reports POST from 13:00 while the schedule still has the regular session open.
    const now = est(2026, 11, 8, 13, 5);
    const post = { priceAt: iso(est(2026, 11, 8, 13, 4)), priceSession: 'POST' as const };
    const close = { priceAt: iso(est(2026, 11, 8, 13, 0)), priceSession: 'REGULAR' as const };
    expect(hasSessionPrice(post, 'POST', now)).toBe(true);
    expect(hasSessionPrice(close, 'POST', now)).toBe(false);
  });
});
