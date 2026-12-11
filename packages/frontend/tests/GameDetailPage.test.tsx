import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { useAuthStore } from '@/stores/authStore';
import { useQuoteDialogStore } from '@/stores/quoteDialogStore';
import type { GameStatus, HoldingPriceStatus, StockQuote } from '@markettrader/shared';
import { useLiveStore } from '@/stores/liveStore';

// Mutable so a test can render the page for a game in another phase.
const gameFixture = vi.hoisted(() => ({ status: 'active' as GameStatus }));
// What the REST quote for the selected symbol has returned, if anything.
const quoteFixture = vi.hoisted(() => ({
  data: undefined as StockQuote | undefined,
  dataUpdatedAt: 0,
}));
// How the server priced the AAPL holding, and when this browser received the
// portfolio (undefined: untimed, so its server price only fills in).
const aaplFixture = vi.hoisted(() => ({
  priceStatus: 'live' as HoldingPriceStatus,
  portfolioAt: undefined as number | undefined,
}));

vi.mock('@/api/games', async () => {
  const actual = await vi.importActual<typeof import('@/api/games')>('@/api/games');
  return {
    ...actual,
    useGame: (id: string) => ({
      data: id
        ? {
            id,
            name: 'Friday Night Bloodbath',
            status: gameFixture.status,
            startDate: '2026-05-12T00:00:00Z',
            endDate: '2026-05-25T23:59:59Z',
            startingBalance: 100000,
            leaderboard: [
              { playerId: 'u2', username: 'tristan', rank: 1, totalValue: 118902, cashBalance: 12402 },
              { playerId: 'u3', username: 'marcus', rank: 2, totalValue: 95000, cashBalance: 1000 },
            ],
            createdBy: 'u2',
            allowShortSelling: false,
            allowLimitOrders: false,
            allowStopOrders: false,
            allowBracketOrders: false,
            allowGTC: false,
          }
        : undefined,
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    }),
  };
});

vi.mock('@/api/discover', () => ({
  useDiscover: () => ({ data: { status: 'preparing' }, isLoading: false, isError: false }),
}));

vi.mock('@/api/trades', () => ({
  usePortfolio: () => ({
    data: {
      cashBalance: 12402,
      totalValue: 118902,
      reservedCash: 0,
      holdings: [
        aaplFixture.priceStatus === 'unavailable'
          ? {
              symbol: 'AAPL',
              quantity: 120,
              reservedQuantity: 0,
              avgCostBasis: 175,
              currentPrice: 175,
              marketValue: 21000,
              unrealizedPnL: 0,
              unrealizedPnLPercent: 0,
              priceStatus: 'unavailable',
            }
          : {
              symbol: 'AAPL',
              quantity: 120,
              reservedQuantity: 0,
              avgCostBasis: 175,
              currentPrice: 189.42,
              marketValue: 22730.4,
              unrealizedPnL: 1730.4,
              unrealizedPnLPercent: 8.24,
              priceStatus: aaplFixture.priceStatus,
            },
        {
          symbol: 'NVDA',
          quantity: 40,
          reservedQuantity: 0,
          avgCostBasis: 950,
          currentPrice: 1178.3,
          marketValue: 47132,
          unrealizedPnL: 9132,
          unrealizedPnLPercent: 24.03,
          priceStatus: 'live',
        },
      ],
    },
    dataUpdatedAt: aaplFixture.portfolioAt,
    isLoading: false,
  }),
  useTradeHistory: () => ({ data: [] }),
  useWorkingOrders: () => ({ data: [] }),
  usePendingTrades: () => ({ data: [] }),
  usePlaceTrade: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useCancelWorkingOrder: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useCancelPendingTrade: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

vi.mock('@/api/watchlists', () => ({
  useWatchlists: () => ({ data: [{ id: 'w1', name: 'Tech', symbols: ['TSLA', 'MSFT'] }] }),
  useAddWatchlistSymbol: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useCreateWatchlist: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRenameWatchlist: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteWatchlist: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSetWatchlistNote: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

vi.mock('@/api/stocks', async () => {
  const actual = await vi.importActual<typeof import('@/api/stocks')>('@/api/stocks');
  return {
    ...actual,
    useStockQuote: () => ({ data: quoteFixture.data, dataUpdatedAt: quoteFixture.dataUpdatedAt, isLoading: false }),
    useStockSearch: () => ({ data: [], isLoading: false, error: null }),
  };
});

vi.mock('@/hooks/useGameSocket', () => ({
  useGameSocket: () => undefined,
}));

vi.mock('@/api/achievements', () => ({
  useAchievements: () => ({ data: undefined, isLoading: false }),
  getGameAchievements: vi.fn(),
  getPlayerAchievements: vi.fn(),
  ackAchievementUnlock: vi.fn(),
  achievementKeys: {
    all: ['achievements'],
    game: (g: string) => ['achievements', g, 'all'],
    player: (g: string, p: string) => ['achievements', g, p],
  },
}));

vi.mock('@/components/StockChart', () => ({
  StockChart: ({ symbols }: { symbols: string[] }) => (
    <div data-testid="stockchart">chart-{symbols.join(',') || 'none'}</div>
  ),
  // Used by the quote window, which opens from the quote strip's ticker.
  ChartCanvas: () => null,
  RANGES: [],
}));

import { GameDetailPage } from '@/pages/GameDetailPage';
import { SelectedSymbolProvider } from '@/contexts/SelectedSymbolContext';

function wrap(initialPath = '/games/g1') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[initialPath]}>
        {/* In production the provider lives in AppShell; tests mount the
            page directly so we wrap here. */}
        <SelectedSymbolProvider>
          <Routes>
            <Route path="/games/:gameId" element={<GameDetailPage />} />
          </Routes>
        </SelectedSymbolProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe('GameDetailPage', () => {
  beforeEach(() => {
    useAuthStore.setState({
      token: 't',
      user: { id: 'u2', username: 'tristan', groups: [] },
    });
    gameFixture.status = 'active';
    quoteFixture.data = undefined;
    quoteFixture.dataUpdatedAt = 0;
    aaplFixture.priceStatus = 'live';
    aaplFixture.portfolioAt = undefined;
    useLiveStore.setState({ pricesBySymbol: {} });
    useQuoteDialogStore.getState().closeQuote();
    useQuoteDialogStore.getState().closeTradeOrder();
  });

  it('renders all nine arena panels', () => {
    render(wrap());
    expect(screen.getByText(/leaderboard/i)).toBeInTheDocument();
    expect(screen.getByText(/your portfolio/i)).toBeInTheDocument();
    // QuoteHeader title "Quote · AAPL"
    expect(screen.getByText(/quote/i)).toBeInTheDocument();
    // getAllByText because the mocked StockChart also emits "chart-AAPL"
    expect(screen.getAllByText(/chart/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/holdings/i)).toBeInTheDocument();
    // WatchlistPanel header is now a switcher button labeled with the active
    // list's name ("Tech" per the test mock).
    expect(screen.getByRole('button', { name: /tech/i })).toBeInTheDocument();
    // getAllByText because the panel also shows "No activity yet."
    expect(screen.getAllByText(/activity/i).length).toBeGreaterThan(0);
    // Two SymbolSearchPanel instances render (`lg:hidden` and `hidden lg:block`);
    // jsdom ignores responsive utilities so both show up. Either is acceptable.
    expect(screen.getAllByRole('searchbox').length).toBeGreaterThan(0);
  });

  it('seeds the SelectedSymbolContext with the first holding', () => {
    render(wrap());
    const stockchart = screen.getByTestId('stockchart');
    expect(stockchart).toHaveTextContent('chart-AAPL');
  });

  it('updates the chart when a holding row is clicked', async () => {
    const user = userEvent.setup();
    render(wrap());
    expect(screen.getByTestId('stockchart')).toHaveTextContent('chart-AAPL');
    // The holdings rail is the first NVDA in DOM order; clicking its ticker
    // bubbles to the row button's onSelect handler.
    await user.click(screen.getAllByText('NVDA')[0]!);
    expect(screen.getByTestId('stockchart')).toHaveTextContent('chart-NVDA');
  });

  it('opens the quote window from the selected ticker in the quote strip', async () => {
    const user = userEvent.setup();
    render(wrap());
    await user.click(screen.getByRole('button', { name: 'AAPL details' }));
    expect(useQuoteDialogStore.getState()).toMatchObject({ open: true, symbol: 'AAPL' });
  });

  it('marks the current user row in the leaderboard', () => {
    render(wrap());
    const meRow = screen.getByText('tristan').closest('li');
    expect(meRow?.getAttribute('data-current-user')).toBe('true');
  });

  describe('trade affordances by game status', () => {
    function tradeButtons() {
      return {
        buy: screen.getByRole('button', { name: 'BUY' }),
        sell: screen.getByRole('button', { name: 'SELL' }),
      };
    }

    it('offers Buy and Sell while the game is active', () => {
      render(wrap());
      expect(tradeButtons().buy).toBeEnabled();
      expect(tradeButtons().sell).toBeEnabled();
    });

    it('offers no way to trade before the game starts', async () => {
      gameFixture.status = 'pending';
      render(wrap());
      expect(tradeButtons().buy).toBeDisabled();
      expect(tradeButtons().sell).toBeDisabled();
      useQuoteDialogStore.getState().openQuote('AAPL');
      expect(await screen.findByRole('link', { name: /view aapl on tradingview/i })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /trade aapl/i })).toBeNull();
    });

    // Business Rule 5: the server refuses every trade unless the game is active.
    it('disables Buy and Sell once the game has ended', () => {
      gameFixture.status = 'ended';
      render(wrap());
      expect(tradeButtons().buy).toBeDisabled();
      expect(tradeButtons().sell).toBeDisabled();
    });

    it('offers no Trade button in the quote window once the game has ended', async () => {
      gameFixture.status = 'ended';
      render(wrap());
      useQuoteDialogStore.getState().openQuote('AAPL');
      expect(await screen.findByRole('link', { name: /view aapl on tradingview/i })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /trade aapl/i })).toBeNull();
    });
  });

  // The quote strip's wiring into the position view (whose own suite carries
  // the precedence rule). AAPL: live 101, REST quote 102, portfolio row 189.42.
  describe('quote strip price', () => {
    const tick = (price: number): StockQuote => ({
      symbol: 'AAPL',
      price,
      change: 1.5,
      changePercent: 0.5,
      fetchedAt: '2026-05-14T00:00:00Z',
    });

    function strip() {
      // Label span → PanelHeader → Panel.
      const panel = screen.getByText(/^Quote · AAPL$/).parentElement!.parentElement!;
      return {
        price: panel.querySelector('.text-xl')?.textContent ?? null,
        change: panel.querySelector('span.text-xs.text-gain, span.text-xs.text-loss')?.textContent ?? null,
      };
    }

    it.each([
      { live: true, quote: true, price: '101.00', change: '+1.50 (+0.50%)' },
      { live: false, quote: true, price: '102.00', change: '+1.50 (+0.50%)' },
      { live: false, quote: false, price: '189.42', change: null },
    ])('live=$live quote=$quote → $price', ({ live, quote, price, change }) => {
      if (live) useLiveStore.getState().applyPriceUpdate([tick(101)]);
      if (quote) quoteFixture.data = tick(102);
      render(wrap());
      expect(strip()).toEqual({ price, change });
    });

    describe('against a fetched quote, the later observation wins', () => {
      beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
      afterEach(() => vi.useRealTimers());

      const tickAt = (observedAt: number, price: number) => {
        vi.setSystemTime(observedAt);
        useLiveStore.getState().applyPriceUpdate([{ ...tick(price), change: 3, changePercent: 3 }]);
      };

      it.each([
        // A tick kept through a reconnect, and a quote refetched since: price and change both follow the quote.
        { tickAt: 1_000, quoteAt: 61_000, price: '102.00', change: '+1.50 (+0.50%)' },
        // A quote fetched a minute before the tick that just arrived.
        { tickAt: 61_000, quoteAt: 1_000, price: '101.00', change: '+3.00 (+3.00%)' },
        // A refetch landing 3 ms after a tick shows until the next tick, at most one poll interval.
        { tickAt: 61_000, quoteAt: 61_003, price: '102.00', change: '+1.50 (+0.50%)' },
      ])('tick at $tickAt, quote at $quoteAt → $price', ({ tickAt: t, quoteAt, price, change }) => {
        tickAt(t, 101);
        quoteFixture.data = tick(102);
        quoteFixture.dataUpdatedAt = quoteAt;
        render(wrap());
        expect(strip()).toEqual({ price, change });
      });
    });

    // The holdings row, the portfolio total and the strip all take the later of
    // the kept tick and the portfolio's server price, so they agree.
    describe('against a refetched portfolio, the later observation wins', () => {
      beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
      afterEach(() => vi.useRealTimers());

      function aaplHolding() {
        return screen.getByRole('button', { name: /^AAPL,/ });
      }
      function portfolioPanel() {
        return screen.getByText(/your portfolio/i).parentElement!.parentElement!;
      }

      it.each([
        // A tick kept while the socket is down, and a portfolio refetched since: no change, the server carries none.
        { tickAt: 1_000, portfolioAt: 61_000, price: '189.42', change: null, row: '$22,730.40', total: '$118,902.00' },
        // A tick that just arrived beats a portfolio fetched earlier. 118,902 − 22,730.40 + 120 × 200
        { tickAt: 61_000, portfolioAt: 1_000, price: '200.00', change: '+1.50 (+0.50%)', row: '$24,000.00', total: '$120,171.60' },
      ])('tick at $tickAt, portfolio at $portfolioAt → $price', ({ tickAt, portfolioAt, price, change, row, total }) => {
        vi.setSystemTime(tickAt);
        useLiveStore.getState().applyPriceUpdate([tick(200)]);
        aaplFixture.portfolioAt = portfolioAt;
        render(wrap());
        expect(strip()).toEqual({ price, change });
        expect(aaplHolding()).toHaveTextContent(row);
        expect(portfolioPanel()).toHaveTextContent(total);
      });
    });

    it('never shows the cost basis of a holding the server could not quote', () => {
      aaplFixture.priceStatus = 'unavailable';
      render(wrap());
      expect(strip()).toEqual({ price: '—No quote', change: null });
    });

    it("labels the holding's delayed server price", () => {
      aaplFixture.priceStatus = 'delayed';
      render(wrap());
      expect(strip().price).toBe('189.42Delayed');
    });
  });

  // Server total $118,902 against a $100,000 start; AAPL is 120 shares the
  // server valued at $22,730.40.
  describe('portfolio total', () => {
    function portfolioPanel() {
      return screen.getByText(/your portfolio/i).parentElement!.parentElement!;
    }

    it("is the server's total without a live tick", () => {
      render(wrap());
      expect(portfolioPanel()).toHaveTextContent('$118,902.00');
      expect(portfolioPanel()).toHaveTextContent('+18.90%');
    });

    it('moves with a live tick on a held symbol', () => {
      useLiveStore.setState({
        pricesBySymbol: {
          AAPL: { symbol: 'AAPL', price: 200, change: 0, changePercent: 0, fetchedAt: '2026-05-14T00:00:00Z' },
        },
      });
      render(wrap());
      // 118,902 − 22,730.40 + 120 × 200
      expect(portfolioPanel()).toHaveTextContent('$120,171.60');
      expect(portfolioPanel()).toHaveTextContent('+20.17%');
    });

    it('says so while a holding is carried at cost, until a tick prices it', () => {
      aaplFixture.priceStatus = 'unavailable';
      const { unmount } = render(wrap());
      expect(portfolioPanel()).toHaveTextContent(/no current quote and are valued at cost/);
      unmount();

      useLiveStore.setState({
        pricesBySymbol: {
          AAPL: { symbol: 'AAPL', price: 200, change: 0, changePercent: 0, fetchedAt: '2026-05-14T00:00:00Z' },
        },
      });
      render(wrap());
      expect(portfolioPanel()).not.toHaveTextContent(/valued at cost/);
    });

    it('adds no note while every holding is priced', () => {
      render(wrap());
      expect(portfolioPanel()).not.toHaveTextContent(/valued at cost/);
    });
  });
});
