import { afterEach, describe, expect, it, vi } from 'vitest';
import { AlpacaProvider } from '../../src/providers/alpaca.js';
import { StockProviderError } from '../../src/providers/index.js';

describe('AlpacaProvider.getQuote failures', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports a transport failure as PROVIDER_ERROR', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
    const err = await new AlpacaProvider('id', 'secret').getQuote('AAPL').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StockProviderError);
    expect((err as StockProviderError).code).toBe('PROVIDER_ERROR');
  });

  it('reports an unreadable body as PROVIDER_ERROR', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>', { status: 200 })));
    const err = await new AlpacaProvider('id', 'secret').getQuote('AAPL').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StockProviderError);
    expect((err as StockProviderError).code).toBe('PROVIDER_ERROR');
  });

  it('still prices a well-formed quote', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ quote: { ap: 123.45 } }), { status: 200 })),
    );
    const quote = await new AlpacaProvider('id', 'secret').getQuote('AAPL');
    expect(quote.price).toBe(123.45);
  });
});

describe('AlpacaProvider.getDetails failures', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports a transport failure as PROVIDER_ERROR', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
    const err = await new AlpacaProvider('id', 'secret').getDetails('AAPL').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StockProviderError);
    expect((err as StockProviderError).code).toBe('PROVIDER_ERROR');
  });

  it('reports an unreadable snapshot body as PROVIDER_ERROR', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response('<html>', { status: 200 })));
    const err = await new AlpacaProvider('id', 'secret').getDetails('AAPL').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StockProviderError);
    expect((err as StockProviderError).code).toBe('PROVIDER_ERROR');
  });

  it('still reads a well-formed snapshot', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(
        async () => new Response(JSON.stringify({ latestTrade: { p: 123.45 }, prevDailyBar: { c: 120 } }), { status: 200 }),
      ),
    );
    const details = await new AlpacaProvider('id', 'secret').getDetails('AAPL');
    expect(details.price).toBe(123.45);
    expect(details.previousClose).toBe(120);
  });
});
