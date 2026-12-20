import type { MarketStatusResult, StockDetails, StockHistoryBar, StockQuote, StockSearchResult } from '@markettrader/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe } from 'vitest';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { CachedProvider } from '../../src/providers/index.js';
import { ScriptedLlmClient } from '../../src/providers/llm/scripted.js';
import { CachedMarketStatus, MockMarketStatus } from '../../src/providers/market-status/index.js';
import { MockProvider } from '../../src/providers/mock.js';
import { bearer, createBenchApp, injectOk } from '../helpers/app.js';
import { openBenchDb } from '../helpers/db.js';
import { bench } from '../helpers/bench.js';
import { benchOptions, sized } from '../helpers/options.js';
import { SEED_SYMBOLS, seedWorld } from '../helpers/seed.js';

const HOUR_MS = 3_600_000;
const BATCH = sized(50, 5);
const BATCH_SYMBOLS = SEED_SYMBOLS.slice(0, BATCH);
const ANALYSED_SYMBOL = 'AAPL';

/** The mock upstream, counting what reaches it: a "cache hit" that fetched is not one. */
class CountingMock extends MockProvider {
  quotesFetched = 0;
  searches = 0;

  override async getQuote(symbol: string): Promise<StockQuote> {
    this.quotesFetched += 1;
    return super.getQuote(symbol);
  }

  override async searchSymbols(query: string): Promise<StockSearchResult[]> {
    this.searches += 1;
    return super.searchSymbols(query);
  }
}

/** A mock with a batch endpoint, which Yahoo has and the plain mock and Alpaca do not. */
class BatchMock extends CountingMock {
  async getQuotes(symbols: string[]): Promise<Map<string, StockQuote>> {
    const quotes = new Map<string, StockQuote>();
    for (const symbol of symbols) quotes.set(symbol, await this.getQuote(symbol));
    return quotes;
  }
}

const freshConfig = RuntimeConfig.fromEnvironment({
  STOCK_CACHE_TTL_MS: HOUR_MS,
  STOCK_SEARCH_CACHE_TTL_MS: HOUR_MS,
  STOCK_HISTORY_CACHE_TTL_MS: HOUR_MS,
  // The fresh-generation row spends one per iteration; the default is 50 a day.
  ANALYSIS_MAX_GENERATIONS_PER_DAY: 1_000_000_000,
});
// 0, not 1: a row is fresh while `age < ttl`, and a read in the same
// millisecond as its write has age 0.
const expiredConfig = RuntimeConfig.fromEnvironment({ STOCK_CACHE_TTL_MS: 0 });

const cachedUpstream = new CountingMock();
const missedUpstream = new CountingMock();
const batchUpstream = new BatchMock();
const rawMock = new MockProvider();
const llm = new ScriptedLlmClient();

let cached: CachedProvider;
let missed: CachedProvider;
let missedBatch: CachedProvider;
let marketStatus: CachedMarketStatus;
let app: FastifyInstance;
let reader: { authorization: string };
let generator: { authorization: string };

let warmFetches: number;
let warmSearches: number;
let warmHistory: StockHistoryBar[];
let warmDetails: StockDetails;
let warmStatus: MarketStatusResult;
let generated = 0;

beforeAll(async () => {
  const db = await openBenchDb();
  cached = new CachedProvider(db, cachedUpstream, freshConfig);
  missed = new CachedProvider(db, missedUpstream, expiredConfig);
  missedBatch = new CachedProvider(db, batchUpstream, expiredConfig);
  marketStatus = new CachedMarketStatus(new MockMarketStatus(), HOUR_MS);

  // On the empty table, so every symbol is fetched by this provider and it
  // holds the market state a running server would have for a cached row.
  const warmed = await cached.getQuotes([...BATCH_SYMBOLS]);
  if (warmed.size !== BATCH) throw new Error(`warmed ${warmed.size} of ${BATCH} quotes`);
  warmHistory = await cached.getHistory('AAPL', '1mo');
  warmDetails = await cached.getDetails('AAPL');
  await cached.searchSymbols('A');
  warmStatus = await marketStatus.getStatus();
  warmFetches = cachedUpstream.quotesFetched;
  warmSearches = cachedUpstream.searches;

  app = await createBenchApp({ llmClient: llm, runtimeConfig: freshConfig });
  const world = await seedWorld(db, { name: 'providers', players: 2 });
  const [first, second] = world.players;
  if (!first || !second) throw new Error('seeded players missing');
  reader = bearer(app, first);
  generator = bearer(app, second);

  const firstAnalysis = await injectOk(app, {
    method: 'POST',
    url: `/stocks/${ANALYSED_SYMBOL}/analysis`,
    headers: reader,
  });
  if (firstAnalysis.json<{ source: string }>().source !== 'generated') {
    throw new Error(`first analysis was not generated: ${firstAnalysis.body.slice(0, 200)}`);
  }
});

afterAll(async () => {
  await app.close();
});

function expectNoFetch(): void {
  if (cachedUpstream.quotesFetched !== warmFetches) throw new Error('a cached quote went upstream');
}

describe('quotes: CachedProvider over the mock provider', () => {
  bench(
    'getQuote: cache hit',
    async () => {
      const quote = await cached.getQuote('AAPL');
      if (quote.price !== 180) throw new Error(`unexpected quote ${JSON.stringify(quote)}`);
      expectNoFetch();
    },
    benchOptions(),
  );

  bench(
    'getQuote: cache miss (upstream fetch + upsert)',
    async () => {
      const before = missedUpstream.quotesFetched;
      const quote = await missed.getQuote('AAPL');
      if (quote.price !== 180 || missedUpstream.quotesFetched !== before + 1) {
        throw new Error('expected exactly one upstream fetch');
      }
    },
    benchOptions(),
  );

  bench(
    `getQuotes: ${BATCH} symbols, all cached`,
    async () => {
      const quotes = await cached.getQuotes([...BATCH_SYMBOLS]);
      if (quotes.size !== BATCH) throw new Error(`${quotes.size} of ${BATCH} quotes`);
      expectNoFetch();
    },
    benchOptions(),
  );

  bench(
    `getQuotes: ${BATCH} symbols, all missed, no batch upstream (mock, Alpaca)`,
    async () => {
      const before = missedUpstream.quotesFetched;
      const quotes = await missed.getQuotes([...BATCH_SYMBOLS]);
      if (quotes.size !== BATCH || missedUpstream.quotesFetched !== before + BATCH) {
        throw new Error(`${quotes.size} quotes from ${missedUpstream.quotesFetched - before} fetches`);
      }
    },
    benchOptions(),
  );

  bench(
    `getQuotes: ${BATCH} symbols, all missed, batch upstream (Yahoo)`,
    async () => {
      const before = batchUpstream.quotesFetched;
      const quotes = await missedBatch.getQuotes([...BATCH_SYMBOLS]);
      if (quotes.size !== BATCH || batchUpstream.quotesFetched !== before + BATCH) {
        throw new Error(`${quotes.size} quotes from ${batchUpstream.quotesFetched - before} fetches`);
      }
    },
    benchOptions(),
  );
});

describe('lookups: history, search, details, market status', () => {
  bench(
    'getHistory 1mo: cached',
    async () => {
      if ((await cached.getHistory('AAPL', '1mo')) !== warmHistory) throw new Error('history was refetched');
    },
    benchOptions(),
  );

  bench(
    'getHistory 1mo: mock provider, no cache',
    async () => {
      const bars = await rawMock.getHistory('AAPL', '1mo');
      if (bars.length !== 30) throw new Error(`${bars.length} bars`);
    },
    benchOptions(),
  );

  bench(
    'searchSymbols: cached results, change% read from the quote cache',
    async () => {
      const results = await cached.searchSymbols('A');
      if (results[0]?.changePercent === undefined) throw new Error('search results were not enriched');
      if (cachedUpstream.searches !== warmSearches) throw new Error('a cached search went upstream');
      expectNoFetch();
    },
    benchOptions(),
  );

  bench(
    'getDetails: cached',
    async () => {
      if ((await cached.getDetails('AAPL')) !== warmDetails) throw new Error('details were refetched');
    },
    benchOptions(),
  );

  bench(
    'market status: cached',
    async () => {
      if ((await marketStatus.getStatus()) !== warmStatus) throw new Error('market status was refetched');
    },
    benchOptions(),
  );
});

describe('stock analysis, through the routes', () => {
  bench(
    'POST /stocks/:symbol/analysis: cached analysis',
    async () => {
      const response = await injectOk(app, {
        method: 'POST',
        url: `/stocks/${ANALYSED_SYMBOL}/analysis`,
        headers: reader,
      });
      if (!response.body.includes('"source":"cache"')) throw new Error(`not a cache hit: ${response.body.slice(0, 200)}`);
    },
    benchOptions(),
  );

  bench(
    'GET /stocks/:symbol/analysis/status',
    async () => {
      const response = await injectOk(app, {
        method: 'GET',
        url: `/stocks/${ANALYSED_SYMBOL}/analysis/status`,
        headers: reader,
      });
      if (!response.body.includes('"cached":true')) throw new Error(`no cached analysis: ${response.body.slice(0, 200)}`);
    },
    benchOptions(),
  );

  // Last, and by a second user: each run adds a `stock_analyses` row (and a
  // quote cache row for its new symbol), which the rows above would then count.
  bench(
    'POST /stocks/:symbol/analysis: new symbol, scripted model',
    async () => {
      generated += 1;
      const response = await injectOk(app, {
        method: 'POST',
        url: `/stocks/G${generated.toString(36)}/analysis`,
        headers: generator,
      });
      if (!response.body.includes('"source":"generated"')) {
        throw new Error(`not a fresh analysis: ${response.body.slice(0, 200)}`);
      }
    },
    benchOptions(),
  );
});
