import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { setTimeout as sleep } from 'node:timers/promises';
import type { MarketState, PriceSession } from '@markettrader/shared';
import { MockProvider } from '../providers/mock.js';
import type { StockProvider } from '../providers/index.js';
import { MockMarketStatus, type MarketStatusProvider } from '../providers/market-status/index.js';
import { LlmError, type LlmClient, type LlmErrorCode } from '../providers/llm/interface.js';
import { ScriptedLlmClient, completion, type ScriptedStep } from '../providers/llm/scripted.js';

/** The mock backends an app was built on; a null slot is a real backend. */
export interface MockBackends {
  prices: MockProvider | null;
  marketStatus: MockMarketStatus | null;
  llm: ScriptedLlmClient | null;
}

/**
 * Picks out the backends that are mocks, or null when none is — the app is then
 * a real one and gets no control routes. Pass the providers *before* their
 * caching wrappers.
 */
export function findMockBackends(
  provider: StockProvider,
  marketStatus: MarketStatusProvider,
  llm: LlmClient | null,
): MockBackends | null {
  const mocks: MockBackends = {
    prices: provider instanceof MockProvider ? provider : null,
    marketStatus: marketStatus instanceof MockMarketStatus ? marketStatus : null,
    llm: llm instanceof ScriptedLlmClient ? llm : null,
  };
  return mocks.prices || mocks.marketStatus || mocks.llm ? mocks : null;
}

const MARKET_STATES = [
  'OVERNIGHT',
  'PRE',
  'REGULAR',
  'POST',
  'POSTPOST',
  'PREPRE',
  'CLOSED',
] as const satisfies readonly MarketState[];

const LLM_ERROR_CODES = [
  'AUTH',
  'NO_CREDITS',
  'SPEND_LIMIT',
  'RATE_LIMITED',
  'BAD_REQUEST',
  'REFUSED',
  'UPSTREAM_ERROR',
  'TIMEOUT',
  'TRUNCATED',
  'INVALID_OUTPUT',
  'ABORTED',
] as const satisfies readonly LlmErrorCode[];

const PRICE_SESSIONS = ['OVERNIGHT', 'PRE', 'REGULAR', 'POST'] as const satisfies readonly PriceSession[];

const priceBody = z.object({
  symbol: z.string().trim().min(1).max(16),
  price: z.number().positive().finite(),
  /** The session the price was printed in; omitted, it reads as just printed. */
  printedIn: z.enum(PRICE_SESSIONS).optional(),
});

const marketStateBody = z.object({ state: z.enum(MARKET_STATES) });

const llmStep = z
  .object({
    /** Parsed model output; the service still validates it, so a malformed one is a valid script. */
    answer: z.record(z.string(), z.unknown()).optional(),
    error: z.enum(LLM_ERROR_CODES).optional(),
    /** Keeps the call open this long first, to hold the UI in its loading state. */
    delayMs: z.number().int().min(0).max(30_000).default(0),
  })
  .refine((step) => (step.answer === undefined) !== (step.error === undefined), {
    message: 'a step is either an answer or an error',
  });

const llmBody = z.object({ steps: z.array(llmStep).min(1).max(20) });

function toScriptedStep(step: z.infer<typeof llmStep>): ScriptedStep {
  return async () => {
    if (step.delayMs > 0) await sleep(step.delayMs);
    if (step.error !== undefined) {
      throw new LlmError(step.error, `scripted ${step.error}`, { reachedModel: true });
    }
    return completion(step.answer);
  };
}

/**
 * Test-control routes for an app built on mock backends, which is how the e2e
 * suite moves a price, closes the market, or scripts the LLM (ADR-021). They
 * exist only for the mocks in `mocks` — `validateProductionEnv` refuses every
 * `mock` provider, so a production process never has one — and are admin-only.
 *
 *   POST /__e2e/prices        — make a symbol quote at a price, optionally printed in a named session
 *   POST /__e2e/market-state  — set the trading session
 *   POST /__e2e/llm           — queue the outcomes of the next LLM calls
 *   POST /__e2e/reset         — restore every mock to its starting state
 *
 * A price set here is visible once the quote cache lets it through, so a
 * harness also runs with a near-zero `STOCK_CACHE_TTL_MS` and
 * `MARKET_STATUS_CACHE_TTL_MS`.
 */
export function mockControlRoutes(mocks: MockBackends) {
  return async function (rawApp: FastifyInstance): Promise<void> {
    const app = rawApp.withTypeProvider<ZodTypeProvider>();
    const { prices, marketStatus, llm } = mocks;

    if (prices) {
      app.post(
        '/__e2e/prices',
        { onRequest: rawApp.requireAdmin, schema: { hide: true, body: priceBody } },
        async (request, reply) => {
          prices.setPrice(request.body.symbol, request.body.price, request.body.printedIn);
          return reply.status(204).send();
        },
      );
    }

    if (marketStatus) {
      app.post(
        '/__e2e/market-state',
        { onRequest: rawApp.requireAdmin, schema: { hide: true, body: marketStateBody } },
        async (request, reply) => {
          marketStatus.setState(request.body.state);
          return reply.status(204).send();
        },
      );
    }

    if (llm) {
      app.post(
        '/__e2e/llm',
        { onRequest: rawApp.requireAdmin, schema: { hide: true, body: llmBody } },
        async (request, reply) => {
          llm.queue(...request.body.steps.map(toScriptedStep));
          return reply.status(204).send();
        },
      );
    }

    app.post(
      '/__e2e/reset',
      { onRequest: rawApp.requireAdmin, schema: { hide: true } },
      async (_request, reply) => {
        prices?.resetPrices();
        marketStatus?.reset();
        llm?.reset();
        return reply.status(204).send();
      },
    );
  };
}
