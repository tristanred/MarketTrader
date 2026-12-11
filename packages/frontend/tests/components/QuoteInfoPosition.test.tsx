import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlayerPortfolio, StockQuote } from '@markettrader/shared';
import { useLiveStore } from '@/stores/liveStore';
import { QuoteInfo } from '@/components/QuoteInfo';

const sources = vi.hoisted(() => ({
  details: undefined as { symbol: string; price?: number; change?: number; changePercent?: number; fetchedAt: string } | undefined,
  portfolio: undefined as PlayerPortfolio | undefined,
}));

vi.mock('@/api/stocks', () => ({
  useStockDetails: () => ({ data: sources.details, isError: false }),
  useStockSearch: () => ({ data: [] }),
}));
vi.mock('@/api/market-status', () => ({ useMarketStatus: () => ({ data: undefined }) }));
vi.mock('@/api/trades', () => ({ usePortfolio: () => ({ data: sources.portfolio }) }));
vi.mock('@/components/StockChart', () => ({ ChartCanvas: () => null, RANGES: [] }));
const analyzeMutation = vi.hoisted(() => ({
  mutate: () => {},
  mutateAsync: () => new Promise(() => {}),
  reset: () => {},
  isPending: false,
  data: undefined,
  error: null,
}));
vi.mock('@/api/stock-analysis', () => ({
  useStockAnalysisStatus: () => ({ data: undefined }),
  useAnalyzeStock: () => analyzeMutation,
}));

const SYMBOL = 'AAPL';
const FETCHED_AT = '2026-05-14T00:00:00Z';

function liveTick(price: number): StockQuote {
  return { symbol: SYMBOL, price, change: 1, changePercent: 1, fetchedAt: FETCHED_AT };
}

// 10 shares at a $100 cost basis, which the server last priced at $104.
const HELD: PlayerPortfolio = {
  cashBalance: 1_000,
  holdings: [
    {
      symbol: SYMBOL,
      quantity: 10,
      reservedQuantity: 4,
      avgCostBasis: 100,
      currentPrice: 104,
      marketValue: 1_040,
      unrealizedPnL: 40,
      unrealizedPnLPercent: 4,
      priceStatus: 'live',
    },
  ],
  totalValue: 2_040,
  reservedCash: 0,
};

function heroPrice() {
  return document.querySelector('.text-\\[44px\\]')?.textContent;
}

function unrealized() {
  return screen.getByText('Unrealized').nextElementSibling?.textContent;
}

describe('QuoteInfo prices', () => {
  beforeEach(() => {
    sources.details = undefined;
    sources.portfolio = undefined;
    useLiveStore.setState({ pricesBySymbol: {} });
  });

  // The hero's wiring into the position view (whose own suite carries the
  // precedence rule). Live 101, REST details 103, portfolio row 104.
  it('prices the hero at the live tick over details', () => {
    useLiveStore.setState({ pricesBySymbol: { [SYMBOL]: liveTick(101) } });
    sources.details = { symbol: SYMBOL, price: 103, fetchedAt: FETCHED_AT };
    render(<QuoteInfo symbol={SYMBOL} variant="compact" />);
    expect(heroPrice()).toBe('$101.00');
  });

  it("falls back to the holding's server price before details load", () => {
    sources.portfolio = HELD;
    render(<QuoteInfo symbol={SYMBOL} variant="compact" gameId="g1" />);
    expect(heroPrice()).toBe('$104.00');
  });

  it('shows no price outside a game before details load', () => {
    sources.portfolio = HELD;
    render(<QuoteInfo symbol={SYMBOL} variant="compact" />);
    expect(heroPrice()).toBe('—');
  });

  it("takes the day's change from details even while a live tick prices the hero", () => {
    useLiveStore.setState({ pricesBySymbol: { [SYMBOL]: { ...liveTick(101), change: 5, changePercent: 5.2 } } });
    sources.details = { symbol: SYMBOL, price: 103, change: -2, changePercent: -1.9, fetchedAt: FETCHED_AT };
    render(<QuoteInfo symbol={SYMBOL} variant="compact" />);
    expect(screen.getByText(/today/).parentElement?.textContent).toMatch(/-2\.00 -1\.90%/);
  });

  it('values the position card at the same live price as the hero', () => {
    useLiveStore.setState({ pricesBySymbol: { [SYMBOL]: liveTick(110) } });
    sources.portfolio = HELD;
    render(<QuoteInfo symbol={SYMBOL} variant="compact" gameId="g1" />);
    expect(heroPrice()).toBe('$110.00');
    expect(screen.getByText('4 in orders')).toBeInTheDocument();
    expect(unrealized()).toBe('+$100.00 (+10.00%)');
  });

  it('shows no position card without a game', () => {
    sources.portfolio = HELD;
    render(<QuoteInfo symbol={SYMBOL} variant="compact" />);
    expect(screen.queryByText('Your position')).toBeNull();
  });
});
