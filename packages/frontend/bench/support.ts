/** Small deterministic PRNG, so two runs time the same data. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Rounds to cents, as every price and balance the server sends is. */
export function cents(value: number): number {
  return Math.round(value * 100) / 100;
}

const sink: { last: unknown } = { last: undefined };

/**
 * Takes a benchmark's result. A pure call whose value nothing reads can be
 * optimised away, and the row would then time an empty function.
 */
export function keep(value: unknown): void {
  sink.last = value;
}

/**
 * Throws unless `ok`. Each bench file checks its inputs once, before anything
 * is timed, so no row measures an error or an empty result.
 */
export function requireInput(ok: boolean, what: string): asserts ok {
  if (!ok) throw new Error(`benchmark input is not what the row names: ${what}`);
}
