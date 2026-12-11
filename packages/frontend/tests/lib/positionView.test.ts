import { describe, expect, it } from 'vitest';
import type { EnrichedHolding, GameStatus, PlayerPortfolio } from '@markettrader/shared';
import {
  canTradeIn,
  derivePositionView,
  findHolding,
  liveTotalValue,
  resolveCurrentPrice,
  type PriceInputs,
} from '@/lib/positionView';

// 10 shares at a $100 cost basis, 4 of them in an open sell, server-priced at $104.
const HOLDING: EnrichedHolding = {
  symbol: 'AAPL',
  quantity: 10,
  reservedQuantity: 4,
  avgCostBasis: 100,
  currentPrice: 104,
  marketValue: 1_040,
  unrealizedPnL: 40,
  unrealizedPnLPercent: 4,
  priceStatus: 'live',
};

describe('resolveCurrentPrice', () => {
  // Live 101, quote 102, details 103, portfolio row 104.
  it.each<[PriceInputs, EnrichedHolding | undefined, number | null, string | null]>([
    [{ live: 101, quote: 102, details: 103 }, HOLDING, 101, 'live'],
    [{ quote: 102, details: 103 }, HOLDING, 102, 'quote'],
    [{ details: 103 }, HOLDING, 103, 'details'],
    [{}, HOLDING, 104, 'portfolio'],
    [{ live: 101 }, undefined, 101, 'live'],
    [{ details: 103 }, undefined, 103, 'details'],
    [{}, undefined, null, null],
  ])('%o with holding=%#', (prices, holding, value, source) => {
    const price = resolveCurrentPrice(prices, holding);
    expect(price?.value ?? null).toBe(value);
    expect(price?.source ?? null).toBe(source);
  });

  it('takes a present source even at zero rather than falling through', () => {
    expect(resolveCurrentPrice({ quote: 0, details: 103 })).toEqual({ value: 0, source: 'quote' });
  });
});

describe('derivePositionView', () => {
  it('has no position without a holding, but still a price', () => {
    expect(derivePositionView(undefined, { quote: 102 })).toEqual({
      price: { value: 102, source: 'quote' },
      position: null,
    });
  });

  it('reproduces the server row at the portfolio price', () => {
    const { price, position } = derivePositionView(HOLDING, {});
    expect(price).toEqual({ value: 104, source: 'portfolio' });
    expect(position).toEqual({
      owned: 10,
      reserved: 4,
      available: 6,
      avgCost: 100,
      marketValue: HOLDING.marketValue,
      unrealizedPnL: HOLDING.unrealizedPnL,
      unrealizedPnLPercent: HOLDING.unrealizedPnLPercent,
      priceStatus: 'live',
    });
  });

  it('values the whole owned quantity, reserved shares included, at the live price', () => {
    const { position } = derivePositionView(HOLDING, { live: 120, quote: 102 });
    expect(position).toMatchObject({ marketValue: 1_200, unrealizedPnL: 200, unrealizedPnLPercent: 20 });
  });

  it.each([
    [0, 10],
    [4, 6],
    [10, 0],
  ])('reserved %i of 10 leaves %i available', (reservedQuantity, available) => {
    const { position } = derivePositionView({ ...HOLDING, reservedQuantity }, {});
    expect(position?.owned).toBe(10);
    expect(position?.reserved).toBe(reservedQuantity);
    expect(position?.available).toBe(available);
  });

  it('reports a loss as negative money and percent', () => {
    const { position } = derivePositionView(HOLDING, { live: 90 });
    expect(position?.unrealizedPnL).toBe(-100);
    expect(position?.unrealizedPnLPercent).toBe(-10);
  });

  it('reports 0% on a zero cost basis, as the server does', () => {
    const { position } = derivePositionView({ ...HOLDING, avgCostBasis: 0 }, { live: 5 });
    expect(position?.unrealizedPnL).toBe(50);
    expect(position?.unrealizedPnLPercent).toBe(0);
  });
});

describe('findHolding', () => {
  const portfolio: PlayerPortfolio = {
    cashBalance: 0,
    holdings: [HOLDING, { ...HOLDING, symbol: 'NVDA' }],
    totalValue: 0,
    reservedCash: 0,
  };

  it.each([
    [portfolio, 'NVDA', 'NVDA'],
    [portfolio, 'TSLA', undefined],
    [portfolio, null, undefined],
    [undefined, 'AAPL', undefined],
  ])('%#: %s', (p, symbol, found) => {
    expect(findHolding(p, symbol)?.symbol).toBe(found);
  });
});

describe('canTradeIn', () => {
  it.each<[GameStatus | undefined, boolean]>([
    ['active', true],
    ['pending', false],
    ['ended', false],
    [undefined, false],
  ])('%s → %s', (status, allowed) => {
    expect(canTradeIn(status)).toBe(allowed);
  });
});

describe('liveTotalValue', () => {
  // $500 cash + $300 held by an open buy + AAPL 10 × $104 + NVDA 2 × $900.
  const portfolio: PlayerPortfolio = {
    cashBalance: 500,
    reservedCash: 300,
    holdings: [
      HOLDING,
      { ...HOLDING, symbol: 'NVDA', quantity: 2, reservedQuantity: 0, avgCostBasis: 800, currentPrice: 900, marketValue: 1_800 },
    ],
    totalValue: 500 + 300 + 1_040 + 1_800,
  };
  const tick = (price: number) => ({ price });

  it.each<[string, Record<string, { price: number } | undefined>, number]>([
    ['is the server total without ticks', {}, 3_640],
    ['re-values one held symbol', { AAPL: tick(110) }, 3_640 + 10 * 6],
    ['re-values every held symbol', { AAPL: tick(110), NVDA: tick(850) }, 3_640 + 60 - 100],
    ['ignores ticks for symbols not held', { TSLA: tick(1) }, 3_640],
  ])('%s', (_, prices, expected) => {
    expect(liveTotalValue(portfolio, prices)).toBe(expected);
  });

  it('keeps reserved shares in the total, as the server does', () => {
    // AAPL has 4 of 10 shares in an open sell; all 10 move with the price.
    expect(liveTotalValue(portfolio, { AAPL: tick(204) })).toBe(3_640 + 10 * 100);
  });
});
