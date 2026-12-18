import { describe, it, expect } from 'vitest';
import { revalueAtLivePrices } from '@/lib/positionMath';

const holdings = [
  { symbol: 'AAPL', quantity: 10, currentPrice: 180 },
  { symbol: 'MSFT', quantity: 5, currentPrice: 400 },
];

describe('revalueAtLivePrices', () => {
  it("returns the server's total when no live price has arrived", () => {
    expect(revalueAtLivePrices(100_000, holdings, {})).toBe(100_000);
  });

  it('moves the total by each holding that has a live price', () => {
    expect(revalueAtLivePrices(100_000, holdings, { AAPL: { price: 189 } })).toBe(100_090);
    expect(
      revalueAtLivePrices(100_000, holdings, { AAPL: { price: 189 }, MSFT: { price: 390 } }),
    ).toBe(100_040);
  });

  it('ignores live prices for symbols that are not held', () => {
    expect(revalueAtLivePrices(100_000, holdings, { NVDA: { price: 900 } })).toBe(100_000);
  });

  it('keeps what the server counted beyond the holdings', () => {
    // 5,000 set aside by an open buy is in the total and in no holding.
    expect(revalueAtLivePrices(100_000, [holdings[0]!], { AAPL: { price: 170 } })).toBe(99_900);
  });
});
