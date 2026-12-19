import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { MarketStatusResponse, StockDetails } from '@markettrader/shared';
import { QuoteInfo } from '@/components/QuoteInfo';

const state = vi.hoisted(() => ({
  details: undefined as StockDetails | undefined,
  status: undefined as MarketStatusResponse | undefined,
}));

vi.mock('@/api/stocks', () => ({
  useStockDetails: () => ({ data: state.details, isError: false }),
  useStockSearch: () => ({ data: [] }),
}));
vi.mock('@/api/market-status', () => ({ useMarketStatus: () => ({ data: state.status }) }));
vi.mock('@/api/trades', () => ({ usePortfolio: () => ({ data: undefined }) }));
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

const REGULAR_DETAILS: StockDetails = {
  symbol: 'AAPL',
  price: 100,
  change: 2,
  changePercent: 2.04,
  priceSession: 'REGULAR',
  fetchedAt: '2026-12-08T20:00:00Z',
};

function status(s: MarketStatusResponse['state'], tradingOpen: boolean): MarketStatusResponse {
  return { state: s, tradingOpen, asOf: '2026-12-08T23:00:00Z', source: 'static' };
}

describe('QuoteInfo outside the regular session', () => {
  beforeEach(() => {
    state.details = REGULAR_DETAILS;
    state.status = status('REGULAR', true);
  });

  it('shows no session line for a regular-session price', () => {
    render(<QuoteInfo symbol="AAPL" variant="compact" />);

    expect(screen.getByText('today')).toBeInTheDocument();
    expect(screen.queryByTestId('session-change')).toBeNull();
  });

  it("tags an after-hours price and shows that session's own move under the day's", () => {
    state.details = {
      ...REGULAR_DETAILS,
      price: 100.45,
      priceSession: 'POST',
      sessionChange: 0.45,
      sessionChangePercent: 0.45,
    };
    state.status = status('POST', true);
    render(<QuoteInfo symbol="AAPL" variant="compact" />);

    const line = screen.getByTestId('session-change');
    expect(line).toHaveTextContent('After hours');
    expect(line).toHaveTextContent('+0.45 +0.45%');
    expect(line).toHaveClass('text-gain');
    // The day's move stays the regular session's.
    expect(screen.getByText('today').parentElement).toHaveTextContent('+2.00 +2.04%');
  });

  it('colours a falling overnight move as a loss', () => {
    state.details = {
      ...REGULAR_DETAILS,
      price: 99,
      priceSession: 'OVERNIGHT',
      sessionChange: -1,
      sessionChangePercent: -1,
    };
    state.status = status('OVERNIGHT', true);
    render(<QuoteInfo symbol="AAPL" variant="compact" />);

    const line = screen.getByTestId('session-change');
    expect(line).toHaveTextContent('Overnight');
    expect(line).toHaveTextContent('-1.00 -1.00%');
    expect(line).toHaveClass('text-loss');
  });

  it('still tags the price when the provider gives no session move', () => {
    state.details = { ...REGULAR_DETAILS, priceSession: 'PRE' };
    state.status = status('PRE', true);
    render(<QuoteInfo symbol="AAPL" variant="compact" />);

    expect(screen.getByTestId('session-change')).toHaveTextContent('Pre-market price');
  });
});
