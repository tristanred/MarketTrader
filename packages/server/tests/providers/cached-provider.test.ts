import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  CachedProvider,
  FUNDAMENTALS_CACHE_MAX_ENTRIES,
  FUNDAMENTALS_CACHE_TTL_MS,
} from '../../src/providers/cached-provider.js';
import { StockProviderError } from '../../src/providers/index.js';
import { createTestDb } from '../helpers/app.js';
import { schema } from '../../src/db/index.js';
import type { Db } from '../../src/db/index.js';
import type { StockProvider } from '../../src/providers/index.js';
import type { StockFundamentals } from '../../src/providers/interface.js';
import type {
  StockDetails,
  StockHistoryBar,
  StockHistoryRange,
  StockQuote,
  StockSearchResult,
} from '@markettrader/shared';
import { RuntimeConfig } from '../../src/config/runtime-config.js';

/**
 * Inner-provider double that lets a test set the next response or error and
 * counts invocations so cache hits/misses can be asserted.
 */
class FakeInner implements StockProvider {
  quoteCalls = 0;
  searchCalls = 0;
  nextQuote: StockQuote | null = null;
  nextError: StockProviderError | null = null;
  nextSearch: StockSearchResult[] = [];

  /**
   * Batch-quote double. When `getQuotesImpl` is set, the provider's optional
   * `getQuotes` is exposed; tests that delete it simulate a provider without a
   * batch path. `getQuotesSymbols` records the symbols of the most recent call
   * so cache-miss batching can be asserted.
   */
  getQuotesImpl: ((symbols: string[]) => Promise<Map<string, StockQuote>>) | null = null;
  getQuotesCalls = 0;
  getQuotesSymbols: string[] = [];
  getQuotes?(symbols: string[]): Promise<Map<string, StockQuote>>;

  constructor() {
    this.getQuotes = async (symbols: string[]) => {
      this.getQuotesCalls += 1;
      this.getQuotesSymbols = symbols;
      if (this.getQuotesImpl) return this.getQuotesImpl(symbols);
      return new Map();
    };
  }

  async getQuote(symbol: string): Promise<StockQuote> {
    this.quoteCalls += 1;
    if (this.nextError) throw this.nextError;
    return this.nextQuote ?? {
      symbol,
      price: 100,
      change: 0,
      changePercent: 0,
      fetchedAt: new Date().toISOString(),
    };
  }

  async searchSymbols(_q: string): Promise<StockSearchResult[]> {
    this.searchCalls += 1;
    if (this.nextError) throw this.nextError;
    return this.nextSearch;
  }

  async getHistory(_s: string, _r: StockHistoryRange): Promise<StockHistoryBar[]> {
    if (this.nextError) throw this.nextError;
    return [];
  }

  async getDetails(symbol: string): Promise<StockDetails> {
    if (this.nextError) throw this.nextError;
    return { symbol, fetchedAt: new Date().toISOString() };
  }
}

describe('CachedProvider', () => {
  let db: Db;
  let inner: FakeInner;
  let provider: CachedProvider;

  beforeEach(async () => {
    db = await createTestDb();
    // createTestDb shares one in-memory DB across tests in this file
    // (file::memory:?cache=shared), so clear the persisted quote cache to
    // isolate enrichment tests that reuse symbols.
    await db.delete(schema.stockPriceCache);
    inner = new FakeInner();
    provider = new CachedProvider(db, inner, RuntimeConfig.fromEnvironment());
  });

  describe('marketState on cache hits', () => {
    const quote = (marketState?: StockQuote['marketState']): StockQuote => ({
      symbol: 'SPY',
      price: 500,
      change: 0,
      changePercent: 0,
      fetchedAt: new Date().toISOString(),
      ...(marketState && { marketState }),
    });

    it('re-attaches the state of the last fetch', async () => {
      inner.nextQuote = quote('REGULAR');
      await provider.getQuote('SPY');

      expect((await provider.getQuote('SPY')).marketState).toBe('REGULAR');
      expect(inner.quoteCalls).toBe(1);
    });

    it('forgets it once a newer fetch reports no state, rather than serving the old session', async () => {
      inner.nextQuote = quote('REGULAR');
      await provider.getQuote('SPY');
      await db
        .update(schema.stockPriceCache)
        .set({ fetchedAt: new Date(Date.now() - 3_600_000).toISOString() })
        .where(eq(schema.stockPriceCache.symbol, 'SPY'));
      inner.nextQuote = quote();
      await provider.getQuote('SPY');

      const hit = await provider.getQuote('SPY');

      expect(inner.quoteCalls).toBe(2);
      expect(hit.marketState).toBeUndefined();
    });
  });

  describe('price provenance (priceAt / priceSession)', () => {
    const PRINTED_AT = '2026-12-08T23:30:00.000Z';
    const afterHours = (symbol: string): StockQuote => ({
      symbol,
      price: 355,
      change: -1,
      changePercent: -0.28,
      fetchedAt: new Date().toISOString(),
      priceAt: PRINTED_AT,
      priceSession: 'POST',
    });
    const backdate = (symbol: string, ageMs: number) =>
      db
        .update(schema.stockPriceCache)
        .set({ fetchedAt: new Date(Date.now() - ageMs).toISOString() })
        .where(eq(schema.stockPriceCache.symbol, symbol));

    it('a cache hit keeps the print time and session of the price it serves', async () => {
      inner.nextQuote = afterHours('AAPL');
      await provider.getQuote('AAPL');

      const hit = await provider.getQuote('AAPL');

      expect(inner.quoteCalls).toBe(1);
      expect(hit).toMatchObject({ price: 355, priceAt: PRINTED_AT, priceSession: 'POST' });
    });

    it('survives a restart, because it is stored with the price', async () => {
      inner.nextQuote = afterHours('AAPL');
      await provider.getQuote('AAPL');

      const restarted = new CachedProvider(db, inner, RuntimeConfig.fromEnvironment());
      const hit = await restarted.getQuote('AAPL');

      expect(hit).toMatchObject({ priceAt: PRINTED_AT, priceSession: 'POST' });
    });

    it('a later quote without provenance clears what the row held', async () => {
      inner.nextQuote = afterHours('AAPL');
      await provider.getQuote('AAPL');
      await backdate('AAPL', 90_000);
      inner.nextQuote = { symbol: 'AAPL', price: 351, change: 0, changePercent: 0, fetchedAt: new Date().toISOString() };
      await provider.getQuote('AAPL');

      const hit = await provider.getQuote('AAPL');

      expect(hit.price).toBe(351);
      expect(hit.priceAt).toBeUndefined();
      expect(hit.priceSession).toBeUndefined();
    });

    it('the rate-limited stale fallback keeps it', async () => {
      inner.nextQuote = afterHours('AAPL');
      await provider.getQuote('AAPL');
      await backdate('AAPL', 90_000);
      inner.nextQuote = null;
      inner.nextError = new StockProviderError('RATE_LIMITED', 'mock');

      const stale = await provider.getQuote('AAPL');

      expect(stale).toMatchObject({ stale: true, priceAt: PRINTED_AT, priceSession: 'POST' });
    });

    it('the batch path stores and serves it', async () => {
      inner.getQuotesImpl = async (symbols) => new Map(symbols.map((s) => [s, afterHours(s)]));
      await provider.getQuotes(['AAPL']);

      const hit = await provider.getQuotes(['AAPL']);

      expect(inner.getQuotesCalls).toBe(1);
      expect(hit.get('AAPL')).toMatchObject({ priceAt: PRINTED_AT, priceSession: 'POST' });
    });
  });

  describe('getQuote stale fallback', () => {
    it('on RATE_LIMITED with a recent cache row, returns the cached quote with stale:true', async () => {
      // Prime the cache with a successful fetch.
      inner.nextQuote = {
        symbol: 'AAPL',
        price: 150,
        change: 1,
        changePercent: 0.5,
        fetchedAt: new Date().toISOString(),
      };
      await provider.getQuote('AAPL');
      expect(inner.quoteCalls).toBe(1);

      // Force the cache row to be older than STOCK_CACHE_TTL_MS but younger
      // than STOCK_STALE_PRICE_MAX_AGE_MS by waiting via a manual update.
      // The TTL is 60 s by default; backdate the row by 90 s.
      const past = new Date(Date.now() - 90_000).toISOString();
      const { schema } = await import('../../src/db/index.js');
      const { eq } = await import('drizzle-orm');
      await db.update(schema.stockPriceCache).set({ fetchedAt: past }).where(eq(schema.stockPriceCache.symbol, 'AAPL'));

      // Now make the inner provider throw RATE_LIMITED. CachedProvider should
      // fall back to the (backdated) cache row with stale:true.
      inner.nextQuote = null;
      inner.nextError = new StockProviderError('RATE_LIMITED', 'mock');

      const quote = await provider.getQuote('AAPL');
      expect(quote.price).toBe(150);
      expect(quote.stale).toBe(true);
      expect(inner.quoteCalls).toBe(2); // one prime + one fallback attempt
    });

    it('on RATE_LIMITED without any cache row, the error propagates', async () => {
      inner.nextError = new StockProviderError('RATE_LIMITED', 'mock');
      await expect(provider.getQuote('NEWSYM')).rejects.toBeInstanceOf(StockProviderError);
    });

    it('on PROVIDER_ERROR even with a cache row, the error propagates (no stale fallback)', async () => {
      inner.nextQuote = {
        symbol: 'AAPL',
        price: 150,
        change: 0,
        changePercent: 0,
        fetchedAt: new Date().toISOString(),
      };
      await provider.getQuote('AAPL');
      // Backdate so we go past TTL and try inner again.
      const past = new Date(Date.now() - 90_000).toISOString();
      const { schema } = await import('../../src/db/index.js');
      const { eq } = await import('drizzle-orm');
      await db.update(schema.stockPriceCache).set({ fetchedAt: past }).where(eq(schema.stockPriceCache.symbol, 'AAPL'));

      inner.nextQuote = null;
      inner.nextError = new StockProviderError('PROVIDER_ERROR', 'mock');
      await expect(provider.getQuote('AAPL')).rejects.toBeInstanceOf(StockProviderError);
    });
  });

  describe('open/high/low caching', () => {
    const quoteWithOhlc = (): StockQuote => ({
      symbol: 'AAPL',
      price: 175.5,
      change: 1.2,
      changePercent: 0.69,
      open: 174,
      high: 176.8,
      low: 173.2,
      volume: 42_000_000,
      fetchedAt: new Date().toISOString(),
    });

    it('persists open/high/low on fetch and restores them on a cache hit', async () => {
      inner.nextQuote = quoteWithOhlc();
      const first = await provider.getQuote('AAPL');
      expect(first.open).toBe(174);
      expect(inner.quoteCalls).toBe(1);

      // Second read within TTL must be a cache hit that still carries O/H/L,
      // proving they round-tripped through stock_price_cache (not the inner).
      inner.nextQuote = null;
      const second = await provider.getQuote('AAPL');
      expect(inner.quoteCalls).toBe(1); // served from cache, not re-fetched
      expect(second.open).toBe(174);
      expect(second.high).toBe(176.8);
      expect(second.low).toBe(173.2);
      expect(second.volume).toBe(42_000_000);
    });

    it('carries open/high/low through the rate-limited stale fallback', async () => {
      inner.nextQuote = quoteWithOhlc();
      await provider.getQuote('AAPL');

      const past = new Date(Date.now() - 90_000).toISOString();
      await db
        .update(schema.stockPriceCache)
        .set({ fetchedAt: past })
        .where(eq(schema.stockPriceCache.symbol, 'AAPL'));

      inner.nextQuote = null;
      inner.nextError = new StockProviderError('RATE_LIMITED', 'mock');
      const stale = await provider.getQuote('AAPL');
      expect(stale.stale).toBe(true);
      expect(stale.open).toBe(174);
      expect(stale.high).toBe(176.8);
      expect(stale.low).toBe(173.2);
    });
  });

  describe('getQuotes (batch)', () => {
    const batchQuote = (symbol: string, price: number): StockQuote => ({
      symbol,
      price,
      change: 0,
      changePercent: 0,
      fetchedAt: new Date().toISOString(),
    });

    it('serves fresh cache rows and batches only the misses in one upstream call', async () => {
      inner.nextQuote = batchQuote('AAPL', 150);
      await provider.getQuote('AAPL');

      inner.getQuotesImpl = async (symbols) =>
        new Map(symbols.map((s) => [s, batchQuote(s, 10)]));
      const out = await provider.getQuotes(['AAPL', 'MSFT', 'NVDA']);

      expect(out.get('AAPL')?.price).toBe(150);
      expect(out.get('MSFT')?.price).toBe(10);
      expect(inner.getQuotesCalls).toBe(1);
      expect(inner.getQuotesSymbols).toEqual(['MSFT', 'NVDA']);
    });

    it('on RATE_LIMITED falls back to cached rows with stale:true instead of losing the batch', async () => {
      inner.nextQuote = batchQuote('AAPL', 150);
      await provider.getQuote('AAPL');
      const past = new Date(Date.now() - 90_000).toISOString();
      await db
        .update(schema.stockPriceCache)
        .set({ fetchedAt: past })
        .where(eq(schema.stockPriceCache.symbol, 'AAPL'));

      inner.getQuotesImpl = async () => {
        throw new StockProviderError('RATE_LIMITED', 'mock');
      };
      const out = await provider.getQuotes(['AAPL', 'NEWSYM']);

      expect(out.get('AAPL')?.price).toBe(150);
      expect(out.get('AAPL')?.stale).toBe(true);
      // No cache row to fall back to, so it is simply absent.
      expect(out.has('NEWSYM')).toBe(false);
    });

    it('never throws on an upstream failure — affected symbols are just absent', async () => {
      inner.getQuotesImpl = async () => {
        throw new StockProviderError('PROVIDER_ERROR', 'mock');
      };
      await expect(provider.getQuotes(['AAPL'])).resolves.toEqual(new Map());
    });

    it('fetches misses individually when the inner provider has no batch path', async () => {
      inner.nextQuote = batchQuote('AAPL', 150);
      await provider.getQuote('AAPL');
      delete inner.getQuotes;

      // Alpaca and the mock provider have no getQuotes. A caller cannot detect
      // that — CachedProvider always defines getQuotes — so if the misses were
      // not fetched here they would never be fetched at all, and the price
      // poller would silently stop refreshing under those providers.
      inner.nextQuote = null;
      const callsBefore = inner.quoteCalls;

      const out = await provider.getQuotes(['AAPL', 'MSFT']);

      expect(out.get('AAPL')?.price).toBe(150);
      expect(out.get('MSFT')?.price).toBe(100);
      expect(inner.quoteCalls - callsBefore).toBe(1); // the cache hit stayed a hit
    });

    it('keeps the quotes it already fetched when one fails on a no-batch provider', async () => {
      delete inner.getQuotes;
      let calls = 0;
      inner.getQuote = async (symbol: string) => {
        calls += 1;
        if (symbol === 'BAD') throw new StockProviderError('SYMBOL_NOT_FOUND', 'nope');
        return batchQuote(symbol, 42);
      };

      const out = await provider.getQuotes(['GOOD', 'BAD']);

      expect(calls).toBe(2);
      expect(out.get('GOOD')?.price).toBe(42);
      expect(out.has('BAD')).toBe(false);
    });

    // A caller looks its quote up by the ticker it asked for (an order waits on
    // its stored symbol); a quote filed under the upstream's spelling is lost.
    it('keys a quote by the symbol requested when a no-batch upstream spells it differently', async () => {
      delete inner.getQuotes;
      inner.getQuote = async (symbol: string) =>
        batchQuote(symbol === 'BRK.B' ? 'BRK-B' : symbol.toLowerCase(), 7);

      const out = await provider.getQuotes(['AAPL', 'BRK.B']);

      expect([...out.keys()].sort()).toEqual(['AAPL', 'BRK.B']);
      expect(out.get('AAPL')?.price).toBe(7);
      expect(out.get('BRK.B')?.price).toBe(7);
    });

    it('keys a quote by the symbol requested when the batch upstream files it under another spelling', async () => {
      inner.getQuotesImpl = async (symbols) =>
        new Map(symbols.map((s) => [s === 'BRK.B' ? 'BRK-B' : s.toLowerCase(), batchQuote(s.toLowerCase(), 9)]));
      inner.getQuote = async (symbol: string) => batchQuote(symbol === 'BRK.B' ? 'BRK-B' : symbol, 11);

      const out = await provider.getQuotes(['AAPL', 'BRK.B']);

      expect([...out.keys()].sort()).toEqual(['AAPL', 'BRK.B']);
      // A case-only difference is matched in the batch answer; a symbol the
      // batch answered under no recognisable key is fetched on its own.
      expect(out.get('AAPL')?.price).toBe(9);
      expect(out.get('BRK.B')?.price).toBe(11);
    });

    it('never returns a key that was not requested', async () => {
      inner.getQuotesImpl = async () => new Map([['ZZZZ', batchQuote('ZZZZ', 1)]]);
      inner.getQuote = async () => {
        throw new StockProviderError('SYMBOL_NOT_FOUND', 'nope');
      };

      const out = await provider.getQuotes(['AAPL']);

      expect([...out.keys()]).toEqual([]);
    });
  });

  describe('searchSymbols cache', () => {
    it('serves the second call from the in-memory cache', async () => {
      inner.nextSearch = [{ symbol: 'AAPL', name: 'Apple' }];
      await provider.searchSymbols('aapl');
      await provider.searchSymbols('AAPL'); // case-insensitive key
      expect(inner.searchCalls).toBe(1);
    });

    it('propagates upstream errors (does not cache failures)', async () => {
      inner.nextError = new StockProviderError('RATE_LIMITED', 'mock');
      await expect(provider.searchSymbols('AAPL')).rejects.toBeInstanceOf(StockProviderError);
      // Same query again — should still try the upstream (no negative caching here).
      await expect(provider.searchSymbols('AAPL')).rejects.toBeInstanceOf(StockProviderError);
      expect(inner.searchCalls).toBe(2);
    });
  });

  describe('searchSymbols change% enrichment', () => {
    const quoteFor = (symbol: string, changePercent: number): StockQuote => ({
      symbol,
      price: 100,
      change: 1,
      changePercent,
      fetchedAt: new Date().toISOString(),
    });

    it('enriches results with changePercent from the batch quote', async () => {
      inner.nextSearch = [
        { symbol: 'AAPL', name: 'Apple' },
        { symbol: 'MSFT', name: 'Microsoft' },
      ];
      inner.getQuotesImpl = async () =>
        new Map([
          ['AAPL', quoteFor('AAPL', 1.23)],
          ['MSFT', quoteFor('MSFT', -0.5)],
        ]);

      const results = await provider.searchSymbols('a');
      expect(results.find((r) => r.symbol === 'AAPL')?.changePercent).toBe(1.23);
      expect(results.find((r) => r.symbol === 'MSFT')?.changePercent).toBe(-0.5);
    });

    it('keeps the inner provider assetType through caching and enrichment', async () => {
      inner.nextSearch = [
        { symbol: 'QQQ', name: 'Invesco QQQ Trust', assetType: 'etf' },
        { symbol: 'AAPL', name: 'Apple', assetType: 'stock' },
      ];
      inner.getQuotesImpl = async () => new Map([['QQQ', quoteFor('QQQ', 0.7)]]);

      const expected = [
        { symbol: 'QQQ', name: 'Invesco QQQ Trust', assetType: 'etf', changePercent: 0.7 },
        { symbol: 'AAPL', name: 'Apple', assetType: 'stock' },
      ];
      expect(await provider.searchSymbols('q')).toEqual(expected);
      expect(await provider.searchSymbols('q')).toEqual(expected); // served from the search cache
      expect(inner.searchCalls).toBe(1);
    });

    it('does not freeze the % into the search cache (symbol/name cached, % refreshed via quote path)', async () => {
      inner.nextSearch = [{ symbol: 'AAPL', name: 'Apple' }];
      inner.getQuotesImpl = async () => new Map([['AAPL', quoteFor('AAPL', 1)]]);
      const first = await provider.searchSymbols('aapl');
      expect(first[0]?.changePercent).toBe(1);

      // Backdate the quote-cache row past STOCK_CACHE_TTL_MS so the next call
      // can't reuse it and must re-batch — proving the % is NOT pinned by the
      // 5-min search cache (the symbol/name list still is).
      const past = new Date(Date.now() - 90_000).toISOString();
      await db
        .update(schema.stockPriceCache)
        .set({ fetchedAt: past })
        .where(eq(schema.stockPriceCache.symbol, 'AAPL'));

      inner.getQuotesImpl = async () => new Map([['AAPL', quoteFor('AAPL', 2)]]);
      const second = await provider.searchSymbols('aapl');
      expect(inner.searchCalls).toBe(1); // symbol/name served from the search cache
      expect(second[0]?.changePercent).toBe(2); // % refreshed, not frozen
    });

    it('reuses the persisted quote cache: only cache-miss symbols are batched', async () => {
      // Prime AAPL into the quote cache via a normal getQuote.
      inner.nextQuote = quoteFor('AAPL', 0.7);
      await provider.getQuote('AAPL');
      inner.nextQuote = null;

      inner.nextSearch = [
        { symbol: 'AAPL', name: 'Apple' },
        { symbol: 'MSFT', name: 'Microsoft' },
      ];
      inner.getQuotesImpl = async () => new Map([['MSFT', quoteFor('MSFT', 0.2)]]);

      const results = await provider.searchSymbols('a');
      // AAPL came from the persisted cache; only MSFT was batched.
      expect(inner.getQuotesSymbols).toEqual(['MSFT']);
      expect(results.find((r) => r.symbol === 'AAPL')?.changePercent).toBe(0.7);
      expect(results.find((r) => r.symbol === 'MSFT')?.changePercent).toBe(0.2);
    });

    it('degrades to symbol+name when enrichment fails (search never throws)', async () => {
      inner.nextSearch = [{ symbol: 'AAPL', name: 'Apple' }];
      inner.getQuotesImpl = async () => {
        throw new StockProviderError('RATE_LIMITED', 'mock');
      };
      const results = await provider.searchSymbols('a');
      expect(results).toEqual([{ symbol: 'AAPL', name: 'Apple' }]);
      expect(results[0]?.changePercent).toBeUndefined();
    });

    it('works when the inner provider has no getQuotes (un-enriched, no error)', async () => {
      inner.nextSearch = [{ symbol: 'AAPL', name: 'Apple' }];
      delete inner.getQuotes;
      const results = await provider.searchSymbols('a');
      expect(results).toEqual([{ symbol: 'AAPL', name: 'Apple' }]);
      expect(results[0]?.changePercent).toBeUndefined();
    });

    it('writes freshly-batched quotes back to the persisted cache', async () => {
      inner.nextSearch = [{ symbol: 'NVDA', name: 'NVIDIA' }];
      inner.getQuotesImpl = async () => new Map([['NVDA', quoteFor('NVDA', 3.3)]]);
      await provider.searchSymbols('nv');

      // A subsequent getQuote for NVDA should be served from the cache the
      // enrichment populated — no new inner.getQuote call.
      const before = inner.quoteCalls;
      const q = await provider.getQuote('NVDA');
      expect(q.changePercent).toBe(3.3);
      expect(inner.quoteCalls).toBe(before); // served from cache, not re-fetched
    });
  });
});

describe('CachedProvider.getMarketMovers', () => {
  it('is absent when the wrapped provider has no market movers', async () => {
    const db = await createTestDb();
    const inner = new FakeInner();
    expect(new CachedProvider(db, inner, RuntimeConfig.fromEnvironment()).getMarketMovers).toBeUndefined();
  });

  it('passes through to the wrapped provider when it has one, uncached', async () => {
    const db = await createTestDb();
    const inner = new FakeInner() as FakeInner & Pick<StockProvider, 'getMarketMovers'>;
    let calls = 0;
    inner.getMarketMovers = async (kind, count) => {
      calls += 1;
      return [{ symbol: 'AAA', name: kind, price: 1, changePct: count }];
    };
    const cached = new CachedProvider(db, inner, RuntimeConfig.fromEnvironment());

    expect(await cached.getMarketMovers?.('losers', 5)).toEqual([
      { symbol: 'AAA', name: 'losers', price: 1, changePct: 5 },
    ]);
    await cached.getMarketMovers?.('losers', 5);
    expect(calls).toBe(2);
  });
});

describe('CachedProvider.getFundamentals', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Wraps a fake whose fundamentals come from `impl`; `calls` records every upstream symbol. */
  async function withFundamentals(
    impl: (symbol: string) => Promise<StockFundamentals>,
  ): Promise<{ cached: CachedProvider; calls: string[] }> {
    const calls: string[] = [];
    const inner = new FakeInner() as FakeInner & Pick<StockProvider, 'getFundamentals'>;
    inner.getFundamentals = (symbol) => {
      calls.push(symbol);
      return impl(symbol);
    };
    const db = await createTestDb();
    return { cached: new CachedProvider(db, inner, RuntimeConfig.fromEnvironment()), calls };
  }

  it('is absent when the wrapped provider has no fundamentals', async () => {
    const db = await createTestDb();
    const cached = new CachedProvider(db, new FakeInner(), RuntimeConfig.fromEnvironment());
    expect(cached.getFundamentals).toBeUndefined();
  });

  it('serves a repeat within the TTL from memory and refetches after it', async () => {
    const { cached, calls } = await withFundamentals(async (symbol) => ({ sector: symbol }));
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

    expect(await cached.getFundamentals?.('AAPL')).toEqual({ sector: 'AAPL' });
    clock.mockReturnValue(now + FUNDAMENTALS_CACHE_TTL_MS - 1);
    expect(await cached.getFundamentals?.('AAPL')).toEqual({ sector: 'AAPL' });
    expect(calls).toEqual(['AAPL']);

    clock.mockReturnValue(now + FUNDAMENTALS_CACHE_TTL_MS);
    await cached.getFundamentals?.('AAPL');
    expect(calls).toEqual(['AAPL', 'AAPL']);
  });

  it('does not cache failures', async () => {
    let fail = true;
    const { cached, calls } = await withFundamentals(async () => {
      if (fail) throw new StockProviderError('RATE_LIMITED', 'mock');
      return { sector: 'Technology' };
    });

    await expect(cached.getFundamentals?.('AAPL')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    fail = false;
    expect(await cached.getFundamentals?.('AAPL')).toEqual({ sector: 'Technology' });
    expect(calls).toEqual(['AAPL', 'AAPL']);
  });

  it(`evicts the oldest symbol past ${FUNDAMENTALS_CACHE_MAX_ENTRIES} entries`, async () => {
    const { cached, calls } = await withFundamentals(async (symbol) => ({ sector: symbol }));
    for (let i = 0; i < FUNDAMENTALS_CACHE_MAX_ENTRIES; i++) {
      await cached.getFundamentals?.(`S${i}`);
    }

    await cached.getFundamentals?.(`S${FUNDAMENTALS_CACHE_MAX_ENTRIES}`);
    calls.length = 0;
    await cached.getFundamentals?.('S1');
    expect(calls).toEqual([]);
    await cached.getFundamentals?.('S0');
    expect(calls).toEqual(['S0']);
  });

  it('refreshing an expired symbol at the cap does not evict a live one', async () => {
    const { cached, calls } = await withFundamentals(async (symbol) => ({ sector: symbol }));
    const now = Date.now();
    const later = now + FUNDAMENTALS_CACHE_TTL_MS;
    // LIVE is the oldest insertion but still fresh at `later`; EXPIRED is not.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    await cached.getFundamentals?.('LIVE');
    clock.mockReturnValue(now);
    await cached.getFundamentals?.('EXPIRED');
    clock.mockReturnValue(later);
    for (let i = 2; i < FUNDAMENTALS_CACHE_MAX_ENTRIES; i++) {
      await cached.getFundamentals?.(`S${i}`);
    }

    calls.length = 0;
    await cached.getFundamentals?.('EXPIRED');
    expect(calls).toEqual(['EXPIRED']);
    await cached.getFundamentals?.('LIVE');
    expect(calls).toEqual(['EXPIRED']);
  });
});
