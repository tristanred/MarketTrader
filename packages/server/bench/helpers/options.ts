import type { BenchRunOptions } from 'vitest';

/** True for the CI smoke pass: every benchmark runs once and no timing is meaningful. */
export const SMOKE = process.env.BENCH_SMOKE === '1';

/**
 * Timing options for one `bench()` call. Every benchmark takes its options from
 * here so the smoke pass can cut all of them to a single iteration.
 */
export function benchOptions(overrides: BenchRunOptions = {}): BenchRunOptions {
  if (SMOKE) return { ...overrides, time: 0, iterations: 1, warmupTime: 0, warmupIterations: 0 };
  // The iteration floors are tinybench 2's, stated because tinybench 6 raised them
  // to 64 and 16: a row that takes most of a second would then run for a minute.
  return { time: 1000, warmupTime: 200, iterations: 10, warmupIterations: 5, ...overrides };
}

/** `full` normally, `smoke` under the smoke pass: for dataset sizes, not timings. */
export function sized<T>(full: T, smoke: T): T {
  return SMOKE ? smoke : full;
}
