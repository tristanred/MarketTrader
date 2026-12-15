import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PlayerPortfolio, StockQuote } from '@markettrader/shared';
import { LivePortfolioPanel } from '@/components/game/arena/LivePortfolioPanel';
import { useLiveStore } from '@/stores/liveStore';

const portfolio = {
  cashBalance: 98_200,
  totalValue: 100_000,
  holdings: [{ symbol: 'AAPL', quantity: 10, reservedQuantity: 0, avgCostBasis: 180, currentPrice: 180 }],
} as unknown as PlayerPortfolio;

const quote = (symbol: string, price: number) => ({ symbol, price }) as StockQuote;

describe('LivePortfolioPanel', () => {
  beforeEach(() => {
    useLiveStore.getState().reset();
  });

  it("shows the server's total until a live price arrives", () => {
    render(<LivePortfolioPanel portfolio={portfolio} startingBalance={100_000} />);

    expect(screen.getByText('$100,000.00')).toBeInTheDocument();
    expect(screen.getByText('$98,200.00')).toBeInTheDocument();
  });

  it('moves value and P&L when a held symbol ticks', () => {
    render(<LivePortfolioPanel portfolio={portfolio} startingBalance={100_000} />);

    act(() => {
      useLiveStore.getState().applyPriceUpdate([quote('AAPL', 189)]);
    });

    expect(screen.getByText('$100,090.00')).toBeInTheDocument();
    expect(screen.getByText('+0.09%')).toBeInTheDocument();
    // Cash is not a price: it only changes with the next portfolio read.
    expect(screen.getByText('$98,200.00')).toBeInTheDocument();
  });

  it('shows the starting balance while the portfolio loads', () => {
    render(<LivePortfolioPanel portfolio={undefined} startingBalance={25_000} />);

    expect(screen.getByText('$25,000.00')).toBeInTheDocument();
  });
});
