import type { StockProvider } from '../interface.js';
import { env } from '../../env.js';
import { AlpacaMarketStatus } from './alpaca.js';
import { CachedMarketStatus } from './cached.js';
import { MockMarketStatus } from './mock.js';
import { ScheduledMarketStatus } from './scheduled.js';
import { StaticMarketStatus } from './static.js';
import { YahooMarketStatus } from './yahoo.js';
import type { MarketStatusProvider } from './interface.js';

/**
 * Builds the upstream {@link MarketStatusProvider} named by `source`
 * (`MARKET_STATUS_PROVIDER`), before {@link onSchedule} wraps it. The Yahoo impl
 * reuses the already-built {@link StockProvider} so it rides the existing
 * cache + rate-limit decorators.
 *
 * @throws {Error} if `source` is `alpaca` and the Alpaca key pair is
 *   missing — fail fast at boot rather than 502 on the first clock request.
 */
export function createMarketStatusProvider(
  stockProvider: StockProvider,
  source: typeof env.MARKET_STATUS_PROVIDER = env.MARKET_STATUS_PROVIDER,
): MarketStatusProvider {
  switch (source) {
    case 'alpaca':
      if (!env.ALPACA_API_KEY_ID || !env.ALPACA_API_SECRET_KEY) {
        throw new Error(
          'MARKET_STATUS_PROVIDER=alpaca requires both ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY',
        );
      }
      return new AlpacaMarketStatus(env.ALPACA_API_KEY_ID, env.ALPACA_API_SECRET_KEY);
    case 'yahoo':
      return new YahooMarketStatus(stockProvider);
    case 'mock':
      return new MockMarketStatus();
    case 'static':
    default:
      return new StaticMarketStatus();
  }
}

/**
 * The status the app serves: `upstream` cached for `cacheTtlMs`, behind the
 * clock schedule. A {@link MockMarketStatus} is cached only — its session is
 * what a test set, whatever the clock says.
 */
export function onSchedule(
  upstream: MarketStatusProvider,
  cacheTtlMs: number | (() => number),
): MarketStatusProvider {
  const cached = new CachedMarketStatus(upstream, cacheTtlMs);
  if (upstream instanceof MockMarketStatus) return cached;
  // The schedule sits outside the cache: a session boundary is a clock fact,
  // and a cached upstream answer must not carry the old session across it.
  return new ScheduledMarketStatus(cached);
}
