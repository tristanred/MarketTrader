import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../db/index.js';
import type { StockProvider } from '../providers/index.js';
import { pruneDiscover, refreshGamePicks, refreshMarketMovers } from '../services/discover.js';
import type { ConfigReader } from '../config/runtime-config.js';
import { startIntervalWorker, type IntervalWorker } from './interval-worker.js';

/** Dependencies for {@link runDiscoverTick} and {@link startDiscoverWorker}. */
export interface DiscoverWorkerDeps {
  db: Db;
  provider: StockProvider;
  logger?: FastifyBaseLogger;
  /** Injectable clock for tests. */
  now?: () => Date;
  /**
   * Whether a regular session is in progress, which holds back the capture of
   * market movers. Defaults to the NYSE calendar. A server running the mock
   * market session answers from it, so its Discover data does not depend on
   * the time of day the process happens to run.
   */
  isSessionOpen?: (now: Date) => boolean;
}

/**
 * One tick of the Discover worker: capture missing market-mover lists (only
 * outside a regular session), generate daily picks for games without one, then
 * prune old rows. Per-list and per-game failures are logged and left for the
 * next tick; this is the only place Discover data is produced, so request
 * handlers never wait on the provider.
 */
export async function runDiscoverTick(deps: DiscoverWorkerDeps): Promise<void> {
  const now = deps.now?.() ?? new Date();
  const onError = (err: unknown, context: string) =>
    deps.logger?.warn({ err, context }, 'discover refresh step failed');
  await refreshMarketMovers(deps.db, deps.provider, now, onError, deps.isSessionOpen);
  await refreshGamePicks(deps.db, deps.provider, now, onError);
  await pruneDiscover(deps.db, now);
}

/**
 * Starts the Discover loop at `DISCOVER_REFRESH_INTERVAL_MS`, firing once at
 * start so a restart doesn't leave games on "preparing" for a full interval.
 */
export function startDiscoverWorker(
  deps: DiscoverWorkerDeps & { config: ConfigReader; intervalMs?: number },
): IntervalWorker {
  return startIntervalWorker(
    'discover',
    () => runDiscoverTick(deps),
    deps.intervalMs ?? (() => deps.config.get('DISCOVER_REFRESH_INTERVAL_MS')),
    (err) => deps.logger?.error({ err }, 'discover tick failed'),
    { immediate: true },
  );
}
