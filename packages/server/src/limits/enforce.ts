import type { FastifyRequest } from 'fastify';
import type { LimitKey } from '@markettrader/shared';
import { LIMIT_CATALOGUE } from './catalogue.js';
import { LimitExceededError } from './errors.js';
import { countOf, oldestCounted, type Reader, type RowKey, type ScopeIds } from './quota-counts.js';
import { subjectOf, type LimitResolver, type LimitSubject } from './resolver.js';

/**
 * Keys whose count lives outside the database — a process-memory counter or a
 * rate-limit store — so the caller supplies it. Keys counted from rows go
 * through {@link LimitEnforcer.enforceCount}, which owns their count.
 */
export type CallerCountedKey = Exclude<LimitKey, RowKey>;

/**
 * Row keys a route enforces by name. Not `openOrders`: a bracket inserts three
 * rows, so its check is `open + rowsToInsert > max`, which only
 * `assertOpenOrderCapacity` makes.
 */
export type EnforcedRowKey = Exclude<RowKey, 'openOrders'>;

/** Called once per denial. The usage tracker is the real recorder. */
export type DenialRecorder = (subject: LimitSubject, key: LimitKey | string) => void;

/** Optional extras for {@link LimitEnforcer.enforce}. */
export interface EnforceOptions {
  /** Seconds until one more would be admitted; only computed on denial. */
  retryAfter?: () => Promise<number | undefined>;
}

/**
 * Seconds until the oldest row counted in a rolling window ages out, rounded up,
 * at least 1. Undefined when no row was counted; the whole window when the
 * timestamp is unparseable, which is the safe upper bound.
 */
export function secondsUntilWindowFrees(
  oldestIso: string | null,
  windowMs: number,
  now: number = Date.now(),
): number | undefined {
  if (oldestIso === null) return undefined;
  const oldest = Date.parse(oldestIso);
  if (Number.isNaN(oldest)) return Math.max(1, Math.ceil(windowMs / 1000));
  return Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
}

/**
 * Applies quota and concurrent limits at their call sites. Resolves first, so an
 * unlimited subject (admin, limits off) never pays for the count query. A key
 * counted from rows is enforced by naming it and its scope ({@link enforceCount});
 * its count and `Retry-After` come from `LIMIT_COUNTS`, never from the caller.
 */
export class LimitEnforcer {
  constructor(
    private readonly resolver: LimitResolver,
    private readonly recordDenial: DenialRecorder = () => {},
  ) {}

  /**
   * Throws {@link LimitExceededError} when the rows `key` counts for `ids` have
   * already reached the request's limit, with `Retry-After` for a windowed key.
   * `reader` is the app `db`, or the insert's transaction where there is one.
   */
  enforceCount<K extends EnforcedRowKey>(
    request: FastifyRequest,
    key: K,
    reader: Reader,
    ids: ScopeIds<K>,
  ): Promise<void> {
    return this.enforceCountFor(subjectOf(request), key, reader, ids);
  }

  /** Same as {@link LimitEnforcer.enforceCount} for a subject not tied to a request. */
  enforceCountFor<K extends EnforcedRowKey>(
    subject: LimitSubject,
    key: K,
    reader: Reader,
    ids: ScopeIds<K>,
  ): Promise<void> {
    const now = Date.now();
    const windowMs = LIMIT_CATALOGUE[key].windowMs;
    return this.check(
      subject,
      key,
      () => countOf(key, reader, ids, now),
      windowMs === null
        ? {}
        : {
            retryAfter: async () =>
              secondsUntilWindowFrees(await oldestCounted(key, reader, ids, now), windowMs, now),
          },
    );
  }

  /** Throws {@link LimitExceededError} when `count()` has already reached the request's limit. */
  enforce(
    request: FastifyRequest,
    key: CallerCountedKey,
    count: () => Promise<number>,
    opts?: EnforceOptions,
  ): Promise<void> {
    return this.enforceFor(subjectOf(request), key, count, opts);
  }

  /** Same as {@link LimitEnforcer.enforce} for a subject not tied to a request. */
  enforceFor(
    subject: LimitSubject,
    key: CallerCountedKey,
    count: () => Promise<number>,
    opts: EnforceOptions = {},
  ): Promise<void> {
    return this.check(subject, key, count, opts);
  }

  private async check(
    subject: LimitSubject,
    key: LimitKey,
    count: () => Promise<number>,
    opts: EnforceOptions,
  ): Promise<void> {
    const resolved = await this.resolver.resolve(subject, key);
    if (resolved.max === null) return;
    if ((await count()) < resolved.max) return;
    this.recordDenial(subject, key);
    const retryAfter = opts.retryAfter ? await opts.retryAfter() : undefined;
    const err = new LimitExceededError({ ...resolved, max: resolved.max }, retryAfter);
    err.recorded = true;
    throw err;
  }
}
