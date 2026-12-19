import { describe, it, expect } from 'vitest';
import { MockProvider, MOCK_PRICE_MAP } from '../../src/providers/mock.js';
import { RANGE_BAR_SECONDS } from '../../src/providers/interface.js';

describe('MockProvider.getQuote', () => {
  it('returns the deterministic price from the built-in map', async () => {
    const p = new MockProvider();
    const q = await p.getQuote('AAPL');
    expect(q.symbol).toBe('AAPL');
    expect(q.price).toBe(MOCK_PRICE_MAP.AAPL);
    expect(typeof q.fetchedAt).toBe('string');
    expect(Number.isNaN(Date.parse(q.fetchedAt))).toBe(false);
  });

  it('stamps the price as printed now, so it can fill in any open session', async () => {
    const p = new MockProvider();
    const q = await p.getQuote('AAPL');
    expect(q.priceAt).toBe(q.fetchedAt);
  });

  it('names the session a price was printed in when a test says so, and when', async () => {
    const p = new MockProvider();
    expect((await p.getQuote('AAPL')).priceSession).toBeUndefined();

    const before = new Date().toISOString();
    p.setPrice('aapl', 150, 'REGULAR');
    const printed = await p.getQuote('AAPL');

    expect(printed).toMatchObject({ price: 150, priceSession: 'REGULAR' });
    expect(printed.priceAt! >= before).toBe(true);
    expect(printed.priceAt! <= printed.fetchedAt).toBe(true);
    expect(await p.getDetails('AAPL')).toMatchObject({ price: 150, priceSession: 'REGULAR', priceAt: printed.priceAt });

    p.setPrice('AAPL', 151);
    expect((await p.getQuote('AAPL')).priceSession).toBeUndefined();
  });

  it('returns $100 for unknown symbols', async () => {
    const p = new MockProvider();
    const q = await p.getQuote('ZZZZ');
    expect(q.price).toBe(100);
  });

  it('uppercases the input symbol', async () => {
    const p = new MockProvider();
    const q = await p.getQuote('aapl');
    expect(q.symbol).toBe('AAPL');
    expect(q.price).toBe(MOCK_PRICE_MAP.AAPL);
  });

  it('accepts an override map and prefers it over built-in', async () => {
    const p = new MockProvider({ AAPL: 999 });
    const q = await p.getQuote('AAPL');
    expect(q.price).toBe(999);
  });
});

describe('MockProvider.searchSymbols', () => {
  it('returns matches by case-insensitive substring', async () => {
    const p = new MockProvider();
    const r = await p.searchSymbols('aa');
    expect(r.map((x: { symbol: string }) => x.symbol)).toContain('AAPL');
  });

  it('returns at most 10 results', async () => {
    const p = new MockProvider();
    const r = await p.searchSymbols('');
    expect(r.length).toBeLessThanOrEqual(10);
  });

  it('returns an empty list for no matches', async () => {
    const p = new MockProvider();
    const r = await p.searchSymbols('ZZZZZZ');
    expect(r).toEqual([]);
  });
});

describe('MockProvider.getHistory', () => {
  it('returns ascending bars for 1d', async () => {
    const p = new MockProvider();
    const bars = await p.getHistory('AAPL', '1d');
    expect(bars.length).toBeGreaterThan(0);
    for (let i = 1; i < bars.length; i++) {
      expect(bars[i]!.time).toBeGreaterThan(bars[i - 1]!.time);
    }
  });

  it('returns internally consistent OHLC bars with volume', async () => {
    const p = new MockProvider();
    const bars = await p.getHistory('AAPL', '5d');
    for (const b of bars) {
      expect(b.low).toBeLessThanOrEqual(Math.min(b.open!, b.close));
      expect(b.high).toBeGreaterThanOrEqual(Math.max(b.open!, b.close));
      expect(b.volume).toBeGreaterThan(0);
    }
  });

  it('spaces bars by RANGE_BAR_SECONDS', async () => {
    const p = new MockProvider();
    const bars = await p.getHistory('AAPL', '5d');
    expect(bars[1]!.time - bars[0]!.time).toBe(RANGE_BAR_SECONDS['5d']);
  });

  it('produces deterministic close prices across calls', async () => {
    const p = new MockProvider();
    const a = await p.getHistory('AAPL', '1d');
    const b = await p.getHistory('AAPL', '1d');
    expect(a.length).toBe(b.length);
    expect(a.map((x: { close: number }) => x.close)).toEqual(
      b.map((x: { close: number }) => x.close),
    );
  });
});

describe('MockProvider.getDetails', () => {
  it('returns a fixed StockDetails for a known symbol', async () => {
    const p = new MockProvider();
    const d = await p.getDetails('AAPL');
    expect(d.symbol).toBe('AAPL');
    expect(d.price).toBe(MOCK_PRICE_MAP.AAPL);
    expect(d.companyName).toBeDefined();
    expect(d.exchange).toBeDefined();
    expect(typeof d.fetchedAt).toBe('string');
    expect(Number.isNaN(Date.parse(d.fetchedAt))).toBe(false);
  });
});

describe('MockProvider.getMarketMovers', () => {
  it('returns deterministic lists priced from the mock price table', async () => {
    const provider = new MockProvider({ NVDA: 123 });
    const gainers = await provider.getMarketMovers('gainers', 3);
    expect(gainers).toHaveLength(3);
    expect(gainers[0]).toEqual({
      symbol: 'NVDA',
      name: 'NVDA Mock Corp.',
      price: 123,
      changePct: 6.2,
    });
    expect(await provider.getMarketMovers('gainers', 3)).toEqual(gainers);
  });

  it('serves all four kinds', async () => {
    const provider = new MockProvider();
    for (const kind of ['gainers', 'losers', 'active', 'trending'] as const) {
      expect((await provider.getMarketMovers(kind, 5)).length).toBe(5);
    }
  });
});

describe('MockProvider.getFundamentals', () => {
  it('is deterministic per symbol and differs across symbols', async () => {
    const p = new MockProvider();
    const a = await p.getFundamentals('aapl');
    expect(await p.getFundamentals('AAPL')).toEqual(a);
    expect((await p.getFundamentals('MSFT')).trailingPE).not.toBe(a.trailingPE);
  });

  it('returns plausible fractions and future earnings', async () => {
    const f = await new MockProvider().getFundamentals('NVDA');
    expect(f.sector).toBe('Technology');
    expect(f.trailingPE).toBeGreaterThan(0);
    expect(f.grossMargins).toBeGreaterThan(0);
    expect(f.grossMargins).toBeLessThan(1);
    expect(f.fiftyTwoWeekHigh).toBeGreaterThan(f.fiftyTwoWeekLow!);
    expect(Date.parse(f.nextEarningsDate!)).toBeGreaterThan(Date.now());
  });
});

describe('MockProvider.setPrice', () => {
  it('moves the quote and the details for that symbol only', async () => {
    const p = new MockProvider();
    p.setPrice('aapl', 212.5);
    expect((await p.getQuote('AAPL')).price).toBe(212.5);
    expect((await p.getDetails('AAPL')).price).toBe(212.5);
    expect((await p.getQuote('MSFT')).price).toBe(MOCK_PRICE_MAP.MSFT);
  });

  it('resetPrices restores the prices it was constructed with, overrides included', async () => {
    const p = new MockProvider({ AAPL: 50 });
    p.setPrice('AAPL', 999);
    p.setPrice('ZZZZ', 7);
    p.resetPrices();
    expect((await p.getQuote('AAPL')).price).toBe(50);
    expect((await p.getQuote('ZZZZ')).price).toBe(100);
  });

  it('leaves the shared price table untouched', () => {
    const before = { ...MOCK_PRICE_MAP };
    new MockProvider().setPrice('AAPL', 1);
    expect(MOCK_PRICE_MAP).toEqual(before);
  });
});
