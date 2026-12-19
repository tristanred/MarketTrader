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
    priceStatus: 'live',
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
    priceStatus: 'live',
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

  // Wiring into the position view, whose own suite carries the valuation rules.
  // AAPL: 120 shares at $175, server value $22,730.40 (+8.24%).
  describe('live ticks', () => {
    function aaplRow() {
      return screen.getByRole('button', { name: /^AAPL,/ });
    }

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

    // While the socket is down the store keeps its last tick; a portfolio
    // refetched since carries a newer server price.
    it.each([
      { tickAt: 1_000, portfolioAt: 61_000, value: '$22,730.40', pnl: '+8.24%' },
      { tickAt: 61_000, portfolioAt: 1_000, value: '$24,000.00', pnl: '+14.29%' },
    ])('tick at $tickAt, portfolio at $portfolioAt → $value', ({ tickAt, portfolioAt, value, pnl }) => {
      useLiveStore.setState({
        pricesBySymbol: {
          AAPL: { symbol: 'AAPL', price: 200, change: 0, changePercent: 0, fetchedAt: '2026-05-14T00:00:00Z', observedAt: tickAt },
        },
      });
      render(<HoldingsPanel rows={ROWS} portfolioObservedAt={portfolioAt} onSelect={vi.fn()} />);
      expect(aaplRow()).toHaveTextContent(value);
      expect(aaplRow()).toHaveTextContent(pnl);
    });
  });

  describe('price status', () => {
    function aaplRow() {
      return screen.getByRole('button', { name: /^AAPL,/ });
    }
    // The server had no quote: AAPL is carried at its $175 cost, 120 × 175.
    const unpriced: HoldingRow = {
      ...ROWS[0]!,
      currentPrice: 175,
      marketValue: 21_000,
      unrealizedPnL: 0,
      unrealizedPnLPercent: 0,
      priceStatus: 'unavailable',
    };

    it('shows a holding with no quote at cost, with no P&L', () => {
      render(<HoldingsPanel rows={[unpriced, ROWS[1]!]} onSelect={vi.fn()} />);
      expect(aaplRow()).toHaveTextContent('at cost$21,000.00');
      expect(aaplRow()).not.toHaveTextContent('+$0');
      expect(aaplRow()).not.toHaveTextContent('0.00%');
      expect(aaplRow()).toHaveTextContent(/175\.00——$/);
      expect(aaplRow()).toHaveAccessibleName(/no quote, valued at cost/);
      expect(screen.getByRole('button', { name: /^NVDA,/ })).not.toHaveTextContent('at cost');
    });

    it('values it at market again once a tick prices it', () => {
      useLiveStore.setState({
        pricesBySymbol: {
          AAPL: { symbol: 'AAPL', price: 200, change: 0, changePercent: 0, fetchedAt: '2026-05-14T00:00:00Z' },
        },
      });
      render(<HoldingsPanel rows={[unpriced]} onSelect={vi.fn()} />);
      expect(aaplRow()).not.toHaveTextContent('at cost');
      expect(aaplRow()).toHaveTextContent('$24,000.00');
      expect(aaplRow()).toHaveTextContent('+14.29%');
    });

    it('labels a delayed price', () => {
      render(<HoldingsPanel rows={[{ ...ROWS[0]!, priceStatus: 'delayed' }, ROWS[1]!]} onSelect={vi.fn()} />);
      expect(screen.getByText('Delayed').className).toMatch(/text-loss/);
      expect(aaplRow()).toHaveTextContent('Delayed$22,730.40');
      expect(aaplRow()).toHaveTextContent('+8.24%');
      expect(aaplRow()).toHaveAccessibleName(/delayed price/);
    });
  });
});
