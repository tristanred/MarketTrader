import { test, type BenchFn, type BenchRunOptions } from 'vitest';

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && 'then' in value && typeof value.then === 'function';
}

const AsyncFunction = (async () => {}).constructor;

/**
 * One benchmark row: a test that registers `fn` and times it with `options`
 * (from `benchOptions()`). Vitest 5 hands `bench` to a test as a fixture and no
 * longer exports it; this keeps a bench file a flat list of rows, each with its
 * own timing options. A row that throws fails its test, and the run with it.
 */
export function bench(name: string, fn: BenchFn, options: BenchRunOptions): void {
  test(name, async ({ bench: register }) => {
    let async = fn.constructor === AsyncFunction;
    if (!async) {
      // tinybench 6 learns whether a function not declared `async` returns a
      // promise by calling it when the row is registered: before `setup`, and
      // without waiting, so that call overlaps the first timed ones (two write
      // transactions: SQLITE_BUSY). Made here instead, after `setup` and
      // awaited, as tinybench 2 made it.
      await options.setup?.();
      const first = fn();
      async = isPromiseLike(first);
      if (async) await first;
    }
    await register(name, { async }, fn).run(options);
  });
}
