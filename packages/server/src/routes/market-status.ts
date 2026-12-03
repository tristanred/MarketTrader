import type { FastifyInstance } from 'fastify';
import type { MarketStatusResponse } from '@markettrader/shared';
import { isTradingOpen, sessionPolicy } from '../services/trading-hours.js';
import { StockProviderError } from '../providers/index.js';
import type { MarketStatusProvider } from '../providers/market-status/index.js';
import type { ConfigReader } from '../config/runtime-config.js';
import { setRetryAfter } from './retry-after.js';

/**
 * Public route exposing the current trading session and whether it counts as
 * open under the live session policy ({@link MarketStatusResponse}).
 * - `RATE_LIMITED` → 429 with `Retry-After` header.
 * - any other upstream error → 502.
 *
 * Used by the frontend status pill, and by the chart to decide whether to
 * merge live ticks; see `packages/frontend/src/components/StockChart.tsx`.
 */
export function marketStatusRoutes(provider: MarketStatusProvider, config: ConfigReader) {
  return async function (app: FastifyInstance): Promise<void> {
    app.get('/market/status', {
      schema: {
        tags: ['Market'],
        summary:
          'Current trading session (OVERNIGHT / PRE / REGULAR / POST / CLOSED) and whether it is open for trading.',
      },
    }, async (_req, reply) => {
      try {
        const status = await provider.getStatus();
        const body: MarketStatusResponse = {
          ...status,
          tradingOpen: isTradingOpen(status.state, sessionPolicy(config)),
        };
        return reply.status(200).send(body);
      } catch (err) {
        if (err instanceof StockProviderError) {
          if (err.code === 'RATE_LIMITED') {
            setRetryAfter(reply, config);
            return reply.status(429).send({ code: err.code, message: err.message });
          }
          return reply.status(502).send({ code: err.code, message: err.message });
        }
        throw err;
      }
    });
  };
}
