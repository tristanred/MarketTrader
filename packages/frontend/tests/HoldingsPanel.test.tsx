import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HoldingsPanel, type HoldingRow } from '@/components/game/arena/HoldingsPanel';
import { useLiveStore } from '@/stores/liveStore';

const ROWS: HoldingRow[] = [
  {
    symbol: 'AAPL',
    name: 'Apple Inc.',
    quantity: 120,
    reservedQuantity: 0,
    avgCostBasis: 175,
    currentPrice: 189.42,
    marketValue: 22730.4,
    unrealizedPnL: 1730.4,
    unrealizedPnLPercent: 8.24,
  },
  {
    symbol: 'NVDA',
    name: 'Nvidia',
    quantity: 40,
    reservedQuantity: 0,
    avgCostBasis: 950,
    currentPrice: 1178.3,
    marketValue: 47132,
    unrealizedPnL: 9132,
    unrealizedPnLPercent: 24.03,
  },
];

describe('HoldingsPanel', () => {
  beforeEach(() => {
    useLiveStore.setState({ pricesBySymbol: {} });
  });

  it('renders one row per holding with all columns', () => {
    render(<HoldingsPanel rows={ROWS} />);
    expect(screen.getByText('AAPL')).toBeInTheDocument();
    expect(screen.getByText('Apple Inc.')).toBeInTheDocument();
    expect(screen.getByText('NVDA')).toBeInTheDocument();
    expect(screen.getByText('Nvidia')).toBeInTheDocument();
    expect(screen.getByText('120')).toBeInTheDocument();
    expect(screen.getByText('+8.24%')).toBeInTheDocument();
    expect(screen.getByText('+24.03%')).toBeInTheDocument();
  });

  it('calls onSelect with the chosen symbol on row click', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<HoldingsPanel rows={ROWS} onSelect={onSelect} />);
    await user.click(screen.getByText('NVDA'));
    expect(onSelect).toHaveBeenCalledWith('NVDA');
  });

  it('renders an empty state when there are no holdings', () => {
    render(<HoldingsPanel rows={[]} />);
    expect(screen.getByText(/no holdings/i)).toBeInTheDocument();
  });

  it('marks the shares open sell orders hold, on that row only', () => {
    render(<HoldingsPanel rows={[{ ...ROWS[0]!, reservedQuantity: 50 }, ROWS[1]!]} onSelect={vi.fn()} />);
    expect(screen.getAllByText(/in orders/)).toHaveLength(1);
    expect(screen.getByText(/50 in orders/)).toBeInTheDocument();
    // The whole position is still listed at its owned quantity.
    expect(screen.getByText('120')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /AAPL.*50 shares in open orders/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /NVDA/ }).getAttribute('aria-label')).not.toMatch(/open orders/);
  });

  it('uses loss color for negative P&L', () => {
    // $175 cost basis priced at $168.875 is −3.5%.
    render(<HoldingsPanel rows={[{ ...ROWS[0]!, currentPrice: 168.875 }]} />);
    expect(screen.getByText('−3.50%').className).toMatch(/text-loss/);
  });

  // AAPL: 120 shares at $175, server value $22,730.40 (+8.24%).
  describe('row price precedence', () => {
    function aaplRow() {
      return screen.getByRole('button', { name: /^AAPL,/ });
    }

    it('values the row at the server price without a live tick', () => {
      render(<HoldingsPanel rows={ROWS} onSelect={vi.fn()} />);
      expect(aaplRow()).toHaveTextContent('$22,730.40');
      expect(aaplRow()).toHaveTextContent('+$1,730');
      expect(aaplRow()).toHaveTextContent('+8.24%');
    });

    it('re-values the row at the live tick', () => {
      useLiveStore.setState({
        pricesBySymbol: {
          AAPL: { symbol: 'AAPL', price: 200, change: 0, changePercent: 0, fetchedAt: '2026-05-14T00:00:00Z' },
        },
      });
      render(<HoldingsPanel rows={ROWS} onSelect={vi.fn()} />);
      expect(aaplRow()).toHaveTextContent('$24,000.00');
      expect(aaplRow()).toHaveTextContent('+$3,000');
      expect(aaplRow()).toHaveTextContent('+14.29%');
    });
  });
});
