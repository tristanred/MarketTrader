import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BroadcastThrottle } from '../../src/ws/broadcast-throttle.js';

describe('BroadcastThrottle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs at once for a key that has been quiet', () => {
    const run = vi.fn();
    const throttle = new BroadcastThrottle(1_000, run);

    throttle.request('g1');

    expect(run).toHaveBeenCalledExactlyOnceWith('g1');
  });

  it('collapses requests inside the interval into one run at its end', () => {
    const run = vi.fn();
    const throttle = new BroadcastThrottle(1_000, run);

    throttle.request('g1');
    vi.advanceTimersByTime(200);
    throttle.request('g1');
    vi.advanceTimersByTime(300);
    throttle.request('g1');
    expect(run).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(499);
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('measures the next interval from the trailing run', () => {
    const run = vi.fn();
    const throttle = new BroadcastThrottle(1_000, run);

    throttle.request('g1');
    vi.advanceTimersByTime(500);
    throttle.request('g1');
    vi.advanceTimersByTime(500);
    expect(run).toHaveBeenCalledTimes(2);

    throttle.request('g1');
    expect(run).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1_000);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('runs again at once after the interval has passed', () => {
    const run = vi.fn();
    const throttle = new BroadcastThrottle(1_000, run);

    throttle.request('g1');
    vi.advanceTimersByTime(1_000);
    throttle.request('g1');

    expect(run).toHaveBeenCalledTimes(2);
  });

  it('throttles each key on its own', () => {
    const run = vi.fn();
    const throttle = new BroadcastThrottle(1_000, run);

    throttle.request('g1');
    throttle.request('g2');

    expect(run.mock.calls).toEqual([['g1'], ['g2']]);
  });

  it('never delays with an interval of zero', () => {
    const run = vi.fn();
    const throttle = new BroadcastThrottle(0, run);

    throttle.request('g1');
    throttle.request('g1');

    expect(run).toHaveBeenCalledTimes(2);
  });

  it('drops scheduled runs when closed', () => {
    const run = vi.fn();
    const throttle = new BroadcastThrottle(1_000, run);

    throttle.request('g1');
    throttle.request('g1');
    throttle.close();
    vi.advanceTimersByTime(5_000);

    expect(run).toHaveBeenCalledTimes(1);
  });
});
