import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { EnrichedHolding, PlayerPortfolio } from '@markettrader/shared';
import { PortfolioSummaryCard } from '@/pages/admin/AdminPortfoliosPage';

const LIVE: EnrichedHolding = {
  symbol: 'AAPL',
  quantity: 10,
  reservedQuantity: 0,
  avgCostBasis: 100,
  currentPrice: 110,
  marketValue: 1_100,
  unrealizedPnL: 100,
  unrealizedPnLPercent: 10,
  priceStatus: 'live',
};
// No quote: carried at its $900 cost.
const UNPRICED: EnrichedHolding = {
  symbol: 'NVDA',
  quantity: 2,
  reservedQuantity: 0,
  avgCostBasis: 900,
  currentPrice: 900,
  marketValue: 1_800,
  unrealizedPnL: 0,
  unrealizedPnLPercent: 0,
  priceStatus: 'unavailable',
};

function renderWith(holdings: EnrichedHolding[]) {
  const data: PlayerPortfolio = {
    cashBalance: 500,
    holdings,
    totalValue: 500 + holdings.reduce((sum, h) => sum + h.marketValue, 0),
    reservedCash: 0,
  };
  render(<PortfolioSummaryCard loading={false} isError={false} data={data} />);
}

function row(symbol: string) {
  return within(screen.getByText(symbol).closest('tr')!).getAllByRole('cell').map((c) => c.textContent);
}

describe('PortfolioSummaryCard', () => {
  it('lists a quoted holding at its price', () => {
    renderWith([LIVE]);
    expect(row('AAPL')).toEqual(['AAPL', '10', '$100.00', '$110.00', '$1,100.00', '$100.00 (+10.00%)']);
    expect(screen.queryByText(/valued at cost/)).toBeNull();
  });

  it('never shows the cost basis under Price for a holding with no quote', () => {
    renderWith([LIVE, UNPRICED]);
    expect(row('NVDA')).toEqual(['NVDA', '2', '$900.00', 'No quote—', 'at cost$1,800.00', '—']);
    expect(screen.getByText(/no current quote and are valued at cost/)).toBeInTheDocument();
  });

  it('labels a delayed price', () => {
    renderWith([{ ...LIVE, priceStatus: 'delayed' }]);
    expect(row('AAPL')[3]).toBe('Delayed$110.00');
  });
});
