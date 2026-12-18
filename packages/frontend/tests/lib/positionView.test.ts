import { describe, expect, it } from 'vitest';
import type { EnrichedHolding, GameStatus, PlayerPortfolio } from '@markettrader/shared';
import {
  canTradeIn,
  derivePositionView,
  findHolding,
  holdingsAtCost,
  liveTotalValue,
  resolveMarketPrice,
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

// The same holding when the server had no quote: carried at its $100 cost.
const UNPRICED: EnrichedHolding = {
  ...HOLDING,
  currentPrice: 100,
  marketValue: 1_000,
  unrealizedPnL: 0,
  unrealizedPnLPercent: 0,
  priceStatus: 'unavailable',
};

const at = (price: number, stale?: boolean) => ({ price, ...(stale !== undefined ? { stale } : {}) });

describe('resolveMarketPrice', () => {
  // Live 101, quote 102, details 103, portfolio row 104.
  it.each<[PriceInputs, EnrichedHolding | undefined, number | null, string | null]>([
    [{ live: at(101), quote: at(102), details: at(103) }, HOLDING, 101, 'live'],
    [{ quote: at(102), details: at(103) }, HOLDING, 102, 'quote'],
    [{ details: at(103) }, HOLDING, 103, 'details'],
    [{}, HOLDING, 104, 'portfolio'],
    [{ live: at(101) }, undefined, 101, 'live'],
    [{ details: at(103) }, undefined, 103, 'details'],
    [{}, undefined, null, null],
  ])('%o with holding=%#', (prices, holding, value, source) => {
    const price = resolveMarketPrice(prices, holding);
    expect(price?.value ?? null).toBe(value);
    expect(price?.source ?? null).toBe(source);
  });

  it('takes a present source even at zero rather than falling through', () => {
    expect(resolveMarketPrice({ quote: at(0), details: at(103) })).toEqual({
      value: 0,
      source: 'quote',
      delayed: false,
    });
  });

  it('skips a response that carried no price', () => {
    expect(resolveMarketPrice({ details: {} }, HOLDING)?.source).toBe('portfolio');
  });

  it('never takes the cost basis of a holding the server could not quote', () => {
    expect(resolveMarketPrice({}, UNPRICED)).toBeNull();
  });

  it('still prices an unquoted holding from a tick, quote or details', () => {
    expect(resolveMarketPrice({ details: at(97) }, UNPRICED)).toEqual({ value: 97, source: 'details', delayed: false });
  });

  describe('recency', () => {
    // Observation times in ms: when this browser received each price.
    const seen = (price: number, observedAt: number | undefined, stale?: boolean) => ({
      ...at(price, stale),
      observedAt,
    });

    it.each<[string, PriceInputs, number, string]>([
      ['a tick kept while the socket is down loses to a fresher quote', { live: seen(101, 1_000), quote: seen(102, 61_000) }, 102, 'quote'],
      ['a tick that just arrived beats a quote fetched a minute ago', { live: seen(101, 61_000), quote: seen(102, 1_000) }, 101, 'live'],
      ['fresher details beat an older tick and quote', { live: seen(101, 1_000), quote: seen(102, 2_000), details: seen(103, 3_000) }, 103, 'details'],
      ['equal times fall back to the fixed order', { live: seen(101, 5_000), quote: seen(102, 5_000) }, 101, 'live'],
      ['untimed sources fall back to the fixed order', { live: at(101), quote: at(102), details: at(103) }, 101, 'live'],
      ['an untimed source counts as oldest', { live: at(101), quote: seen(102, 1) }, 102, 'quote'],
    ])('%s', (_, prices, value, source) => {
      expect(resolveMarketPrice(prices, HOLDING)).toMatchObject({ value, source });
    });

    it("takes the winner's staleness", () => {
      expect(resolveMarketPrice({ live: seen(101, 1_000), quote: seen(102, 2_000, true) })?.delayed).toBe(true);
      expect(resolveMarketPrice({ live: seen(101, 1_000, true), quote: seen(102, 2_000) })?.delayed).toBe(false);
    });

    // The holding's server price, received with the portfolio, races as the last source.
    it.each<[string, PriceInputs, number, string]>([
      ['a portfolio refetched after a kept tick wins', { live: seen(101, 1_000), portfolioObservedAt: 61_000 }, 104, 'portfolio'],
      ['a tick that just arrived beats a portfolio fetched earlier', { live: seen(101, 61_000), portfolioObservedAt: 1_000 }, 101, 'live'],
      ['a quote refetched after the portfolio wins', { quote: seen(102, 61_000), portfolioObservedAt: 1_000 }, 102, 'quote'],
      ['a portfolio refetched after details wins', { details: seen(103, 1_000), portfolioObservedAt: 61_000 }, 104, 'portfolio'],
      ['the portfolio loses every tie', { live: seen(101, 5_000), portfolioObservedAt: 5_000 }, 101, 'live'],
      ['an untimed portfolio only fills in for the others', { live: seen(101, 1) }, 101, 'live'],
      ['an untimed portfolio fills in for nothing else', {}, 104, 'portfolio'],
    ])('%s', (_, prices, value, source) => {
      expect(resolveMarketPrice(prices, HOLDING)).toMatchObject({ value, source });
    });

    it('never races the cost basis of a holding the server could not quote, however recent', () => {
      expect(resolveMarketPrice({ live: seen(101, 1_000), portfolioObservedAt: 61_000 }, UNPRICED)?.source).toBe('live');
      expect(resolveMarketPrice({ portfolioObservedAt: 61_000 }, UNPRICED)).toBeNull();
    });

    it("takes a winning delayed server price's staleness", () => {
      const delayed: EnrichedHolding = { ...HOLDING, priceStatus: 'delayed' };
      expect(resolveMarketPrice({ live: seen(101, 1_000), portfolioObservedAt: 61_000 }, delayed)?.delayed).toBe(true);
      expect(resolveMarketPrice({ live: seen(101, 61_000), portfolioObservedAt: 1_000 }, delayed)?.delayed).toBe(false);
    });
  });

  describe('delayed', () => {
    it.each<[string, PriceInputs, EnrichedHolding, boolean]>([
      ['a fresh tick', { live: at(101) }, HOLDING, false],
      ['a stale tick', { live: at(101, true) }, HOLDING, true],
      ['a stale REST quote', { quote: at(102, true) }, HOLDING, true],
      ['stale details', { details: at(103, true) }, HOLDING, true],
      ['a live server price', {}, HOLDING, false],
      ['a delayed server price', {}, { ...HOLDING, priceStatus: 'delayed' }, true],
      // The winning source decides: a fresh tick clears a delayed server price.
      ['a fresh tick over a delayed server price', { live: at(101) }, { ...HOLDING, priceStatus: 'delayed' }, false],
    ])('is %s → %s', (_, prices, holding, delayed) => {
      expect(resolveMarketPrice(prices, holding)?.delayed).toBe(delayed);
    });
  });
});

describe('derivePositionView', () => {
  it('has no position without a holding, but still a price', () => {
    expect(derivePositionView(undefined, { quote: at(102) })).toEqual({
      price: { value: 102, source: 'quote', delayed: false },
      position: null,
    });
  });

  it('reproduces the server row at the portfolio price', () => {
    const { price, position } = derivePositionView(HOLDING, {});
    expect(price).toEqual({ value: 104, source: 'portfolio', delayed: false });
    expect(position).toEqual({
      owned: 10,
      reserved: 4,
      available: 6,
      avgCost: 100,
      valuedAt: 'market',
      value: HOLDING.marketValue,
      unrealizedPnL: HOLDING.unrealizedPnL,
      unrealizedPnLPercent: HOLDING.unrealizedPnLPercent,
    });
  });

  it('values the whole owned quantity, reserved shares included, at the live price', () => {
    const { position } = derivePositionView(HOLDING, { live: at(120), quote: at(102) });
    expect(position).toMatchObject({ value: 1_200, unrealizedPnL: 200, unrealizedPnLPercent: 20 });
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
    const { position } = derivePositionView(HOLDING, { live: at(90) });
    expect(position?.unrealizedPnL).toBe(-100);
    expect(position?.unrealizedPnLPercent).toBe(-10);
  });

  it('reports 0% on a zero cost basis, as the server does', () => {
    const { position } = derivePositionView({ ...HOLDING, avgCostBasis: 0 }, { live: at(5) });
    expect(position?.unrealizedPnL).toBe(50);
    expect(position?.unrealizedPnLPercent).toBe(0);
  });

  describe('a holding the server could not quote', () => {
    it('has no price, and carries the position at cost with no P&L', () => {
      expect(derivePositionView(UNPRICED, {})).toEqual({
        price: null,
        position: {
          owned: 10,
          reserved: 4,
          available: 6,
          avgCost: 100,
          valuedAt: 'cost',
          value: 1_000,
          unrealizedPnL: null,
          unrealizedPnLPercent: null,
        },
      });
    });

    it('is valued at market again once a tick prices it', () => {
      const { price, position } = derivePositionView(UNPRICED, { live: at(110) });
      expect(price).toEqual({ value: 110, source: 'live', delayed: false });
      expect(position).toMatchObject({ valuedAt: 'market', value: 1_100, unrealizedPnL: 100, unrealizedPnLPercent: 10 });
    });

    it('carries a delayed server price at market, not at cost', () => {
      const { price, position } = derivePositionView({ ...HOLDING, priceStatus: 'delayed' }, {});
      expect(price).toEqual({ value: 104, source: 'portfolio', delayed: true });
      expect(position?.valuedAt).toBe('market');
    });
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

  describe('against the time the portfolio was fetched', () => {
    const seen = (price: number, observedAt: number) => ({ price, observedAt });

    it('keeps the server value of a holding refetched after its tick', () => {
      expect(liveTotalValue(portfolio, { AAPL: seen(110, 1_000) }, 61_000)).toBe(3_640);
    });

    it('re-values a holding whose tick arrived after the portfolio', () => {
      expect(liveTotalValue(portfolio, { AAPL: seen(110, 61_000) }, 1_000)).toBe(3_640 + 10 * 6);
    });

    it('re-values a holding carried at cost at its tick, however recent the portfolio', () => {
      const atCost: PlayerPortfolio = { ...portfolio, holdings: [UNPRICED], totalValue: 800 + 1_000 };
      expect(liveTotalValue(atCost, { AAPL: seen(110, 1_000) }, 61_000)).toBe(800 + 1_100);
    });
  });

  it('keeps a holding carried at cost at its carrying value until a tick prices it', () => {
    const atCost: PlayerPortfolio = { ...portfolio, holdings: [UNPRICED], totalValue: 800 + 1_000 };
    expect(liveTotalValue(atCost, {})).toBe(1_800);
    expect(liveTotalValue(atCost, { AAPL: tick(110) })).toBe(800 + 1_100);
  });
});

describe('holdingsAtCost', () => {
  const portfolio: PlayerPortfolio = {
    cashBalance: 0,
    reservedCash: 0,
    holdings: [UNPRICED, { ...HOLDING, symbol: 'NVDA' }, { ...HOLDING, symbol: 'MSFT', priceStatus: 'delayed' }],
    totalValue: 0,
  };

  it('counts only the holdings the server could not quote', () => {
    expect(holdingsAtCost(portfolio)).toBe(1);
  });

  it('stops counting a holding once a live tick prices it', () => {
    expect(holdingsAtCost(portfolio, { AAPL: { price: 101 } })).toBe(0);
  });

  it('is 0 while the portfolio loads', () => {
    expect(holdingsAtCost(undefined)).toBe(0);
  });

  // Why it takes no portfolio time: recency only picks among prices, and
  // whether any price exists does not depend on when each arrived.
  it.each([HOLDING, { ...HOLDING, priceStatus: 'delayed' as const }, UNPRICED])(
    'carries a %#th holding at cost or not whatever the portfolio time',
    (holding) => {
      for (const live of [undefined, { price: 101, observedAt: 1_000 }]) {
        const untimed = derivePositionView(holding, { live }).position?.valuedAt;
        expect(derivePositionView(holding, { live, portfolioObservedAt: 61_000 }).position?.valuedAt).toBe(untimed);
        expect(derivePositionView(holding, { live, portfolioObservedAt: 1 }).position?.valuedAt).toBe(untimed);
      }
    },
  );
});
