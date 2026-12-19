import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import type { PlayerPortfolio, StockQuote } from '@markettrader/shared';

vi.mock('../src/api/stocks', () => ({
  useStockSearch: vi.fn(),
  useStockQuote: vi.fn(),
  useStockDetails: vi.fn(),
}));
vi.mock('../src/api/trades', () => ({
  usePortfolio: vi.fn(),
  usePlaceTrade: vi.fn(),
}));

import {
  useStockSearch,
  useStockQuote,
  useStockDetails,
} from '../src/api/stocks';
import { usePortfolio, usePlaceTrade } from '../src/api/trades';
import { useLiveStore } from '../src/stores/liveStore';
import { useConnectionStore } from '../src/stores/connectionStore';
import { TradeOrderDialog } from '../src/components/TradeOrderDialog';
import { useToastStore } from '../src/components/ui/toast';

const PRICE = 100;
const SYMBOL = 'AAPL';

function wrap(node: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={qc}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>
  );
}

const liveQuote: StockQuote = {
  symbol: SYMBOL,
  price: PRICE,
  change: 0,
  changePercent: 0,
  fetchedAt: '2026-05-14T00:00:00Z',
};

const baseProps = {
  open: true,
  initialSymbol: SYMBOL,
  gameId: 'g1',
  allowShortSelling: false,
  allowLimitOrders: true,
  allowStopOrders: true,
  allowBracketOrders: true,
  allowGTC: true,
  onOpenChange: vi.fn(),
  onSeeQuote: vi.fn(),
};

const placeMutate = vi.fn();

beforeEach(() => {
  vi.mocked(useStockSearch).mockReturnValue({
    data: [],
    isLoading: false,
    error: null,
  } as unknown as ReturnType<typeof useStockSearch>);
  vi.mocked(useStockQuote).mockReturnValue({
    data: liveQuote,
    isLoading: false,
    error: null,
  } as unknown as ReturnType<typeof useStockQuote>);
  vi.mocked(useStockDetails).mockReturnValue({
    data: { symbol: SYMBOL, companyName: 'Apple Inc.', exchange: 'NASDAQ', price: PRICE },
    isLoading: false,
    error: null,
  } as unknown as ReturnType<typeof useStockDetails>);
  vi.mocked(usePortfolio).mockReturnValue({
    data: {
      cashBalance: 100_000,
      holdings: [
        {
          symbol: SYMBOL,
          quantity: 50,
          reservedQuantity: 0,
          avgCostBasis: 90,
          currentPrice: PRICE,
          marketValue: 50 * PRICE,
          unrealizedPnL: 500,
          unrealizedPnLPercent: 11.11,
          priceStatus: 'live',
        },
      ],
      totalValue: 105_000,
      reservedCash: 0,
    } satisfies PlayerPortfolio,
    isLoading: false,
    error: null,
  } as unknown as ReturnType<typeof usePortfolio>);
  placeMutate.mockReset();
  placeMutate.mockResolvedValue({
    kind: 'executed',
    trade: { id: 't1', gamePlayerId: 'gp1', symbol: SYMBOL, direction: 'buy', quantity: 1, price: PRICE, executedAt: '2026-05-14T00:00:00Z' },
    cashBalance: 100_000 - PRICE,
  });
  vi.mocked(usePlaceTrade).mockReturnValue({
    mutateAsync: placeMutate,
    isPending: false,
  } as unknown as ReturnType<typeof usePlaceTrade>);
  useLiveStore.setState({
    pricesBySymbol: { [SYMBOL]: liveQuote },
    historyBySymbol: {},
  });
  useConnectionStore.setState({ game: 'idle', global: 'idle' });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function submitBtn() {
  // After the redesign the primary CTA reads "Buy/Sell <N> <SYMBOL>" rather
  // than the generic "Submit Order". Match on the direction verb so the
  // helper works for both buy and sell flows.
  return screen.getByRole('button', { name: /^(buy|sell|sell short|buy to cover) \d+ /i });
}

function termButtons() {
  return {
    // The redesigned Term row uses simple "Day" / "Good til canceled" pill
    // labels — no "Order" suffix.
    day: screen.getByRole('button', { name: /^day$/i }),
    gtc: screen.getByRole('button', { name: /good til canceled/i }),
  };
}

const PRICE_TYPE_PILL_NAME: Record<
  'MARKET' | 'LIMIT' | 'STOP' | 'STOP_LIMIT' | 'BRACKET',
  RegExp
> = {
  MARKET: /^market$/i,
  LIMIT: /^limit$/i,
  STOP: /^stop$/i,
  STOP_LIMIT: /^stop limit$/i,
  BRACKET: /^bracket$/i,
};

async function selectPriceType(
  user: ReturnType<typeof userEvent.setup>,
  value: 'MARKET' | 'LIMIT' | 'STOP' | 'STOP_LIMIT' | 'BRACKET',
) {
  await user.click(screen.getByRole('button', { name: PRICE_TYPE_PILL_NAME[value] }));
}

function quickFill(label: string) {
  return screen.getByRole('button', { name: label });
}

function sharesInput() {
  return screen.getByRole('spinbutton');
}

describe('TradeOrderDialog', () => {
  it('badges ETF rows in the symbol suggestions', async () => {
    vi.mocked(useStockSearch).mockReturnValue({
      data: [
        { symbol: 'QQQ', name: 'Invesco QQQ Trust', assetType: 'etf' },
        { symbol: 'QCOM', name: 'Qualcomm', assetType: 'stock' },
      ],
      isLoading: false,
      error: null,
    } as unknown as ReturnType<typeof useStockSearch>);
    const user = userEvent.setup();
    render(wrap(<TradeOrderDialog {...baseProps} initialSymbol={null} />));

    await user.type(screen.getByPlaceholderText('Enter Company or Symbol'), 'q');

    expect((await screen.findByText('QQQ')).closest('button')).toHaveTextContent('ETF');
    expect(screen.getByText('QCOM').closest('button')).not.toHaveTextContent('ETF');
  });

  it('enables the submit button for a default MARKET buy', () => {
    render(wrap(<TradeOrderDialog {...baseProps} />));
    expect(submitBtn()).toBeEnabled();
  });

  it('disables the term toggle when the price type is MARKET', () => {
    render(wrap(<TradeOrderDialog {...baseProps} />));
    const { day, gtc } = termButtons();
    expect(day).toBeDisabled();
    expect(gtc).toBeDisabled();
    // The redesigned dialog surfaces the reason as inline text rather than
    // a tooltip on the buttons.
    expect(screen.getByText(/not used for market orders/i)).toBeInTheDocument();
  });

  it('re-enables the term toggle after switching MARKET → LIMIT', async () => {
    const user = userEvent.setup();
    render(wrap(<TradeOrderDialog {...baseProps} />));
    await selectPriceType(user, 'LIMIT');
    const { day, gtc } = termButtons();
    expect(day).toBeEnabled();
    expect(gtc).toBeEnabled();
  });

  it('LIMIT requires a positive limitPrice', async () => {
    const user = userEvent.setup();
    render(wrap(<TradeOrderDialog {...baseProps} />));
    await selectPriceType(user, 'LIMIT');
    // Effect auto-fills "100.00", so submit is enabled to start.
    expect(submitBtn()).toBeEnabled();

    const limit = screen.getByLabelText(/limit price/i);
    // Setting "0" keeps the field non-empty (so the auto-fill effect doesn't
    // re-populate) but fails the `> 0` validity check.
    fireEvent.change(limit, { target: { value: '0' } });
    expect(submitBtn()).toBeDisabled();

    fireEvent.change(limit, { target: { value: '50' } });
    expect(submitBtn()).toBeEnabled();
  });

  it('BRACKET buy: take profit above and stop loss below the entry', async () => {
    const user = userEvent.setup();
    render(wrap(<TradeOrderDialog {...baseProps} />));
    await selectPriceType(user, 'BRACKET');

    const tp = screen.getByLabelText(/take profit/i);
    const sl = screen.getByLabelText(/stop loss/i);
    fireEvent.change(tp, { target: { value: String(PRICE - 2) } });
    fireEvent.change(sl, { target: { value: String(PRICE - 10) } });
    expect(submitBtn()).toBeDisabled();
    expect(screen.getByText('Must be above the current price').closest('div')).toHaveTextContent(/^Take profit/);

    fireEvent.change(tp, { target: { value: String(PRICE + 10) } });
    fireEvent.change(sl, { target: { value: String(PRICE + 5) } });
    expect(submitBtn()).toBeDisabled();
    expect(screen.getByText('Must be below the current price').closest('div')).toHaveTextContent(/^Stop loss/);

    fireEvent.change(sl, { target: { value: String(PRICE - 10) } });
    expect(submitBtn()).toBeEnabled();
  });

  it('BRACKET: says so under a take profit or stop loss that is not positive', async () => {
    const user = userEvent.setup();
    render(wrap(<TradeOrderDialog {...baseProps} />));
    await selectPriceType(user, 'BRACKET');

    fireEvent.change(screen.getByLabelText(/stop loss/i), { target: { value: '0' } });

    expect(submitBtn()).toBeDisabled();
    expect(screen.getByText(/must be greater than 0/i).closest('div')).toHaveTextContent(/^Stop loss/);
  });

  it('BRACKET: an entry limit that is typed must be positive', async () => {
    const user = userEvent.setup();
    render(wrap(<TradeOrderDialog {...baseProps} />));
    await selectPriceType(user, 'BRACKET');
    expect(submitBtn()).toBeEnabled();

    fireEvent.change(screen.getByLabelText(/entry limit/i), { target: { value: '0' } });

    expect(submitBtn()).toBeDisabled();
    expect(screen.getByText(/must be greater than 0/i)).toBeInTheDocument();
  });

  it('submits a LIMIT buy with the expected payload', async () => {
    const user = userEvent.setup();
    render(wrap(<TradeOrderDialog {...baseProps} />));
    await selectPriceType(user, 'LIMIT');

    const limit = screen.getByLabelText(/limit price/i);
    fireEvent.change(limit, { target: { value: '95' } });
    await user.click(submitBtn());

    expect(placeMutate).toHaveBeenCalledTimes(1);
    expect(placeMutate).toHaveBeenCalledWith({
      symbol: SYMBOL,
      direction: 'buy',
      quantity: 1,
      orderType: 'limit',
      timeInForce: 'day',
      limitPrice: 95,
    });
  });

  it('confirms a fill at the price the server filled, not the quote on screen', async () => {
    useToastStore.setState({ toasts: [] });
    placeMutate.mockResolvedValue({
      kind: 'executed',
      trade: { id: 't1', gamePlayerId: 'gp1', symbol: SYMBOL, direction: 'buy', quantity: 1, price: 101.5, executedAt: '2026-05-14T00:00:00Z' },
      cashBalance: 100_000 - 101.5,
    });
    const user = userEvent.setup();
    render(wrap(<TradeOrderDialog {...baseProps} />));
    await user.click(submitBtn());

    expect(useToastStore.getState().toasts).toMatchObject([
      { title: `Bought 1 ${SYMBOL} at $101.50`, description: 'Total $101.50.', variant: 'success' },
    ]);
  });

  it('disables submit when selling with no holdings', () => {
    vi.mocked(usePortfolio).mockReturnValue({
      data: {
        cashBalance: 100_000,
        holdings: [],
        totalValue: 100_000,
        reservedCash: 0,
      } satisfies PlayerPortfolio,
      isLoading: false,
      error: null,
    } as unknown as ReturnType<typeof usePortfolio>);

    render(wrap(<TradeOrderDialog {...baseProps} />));
    // Switch to Sell via the direction tab.
    fireEvent.click(screen.getByRole('button', { name: /^sell$/i }));
    expect(submitBtn()).toBeDisabled();
  });

  describe('shares held by open sell orders', () => {
    function holdingWith(reservedQuantity: number) {
      vi.mocked(usePortfolio).mockReturnValue({
        data: {
          cashBalance: 100_000,
          holdings: [
            {
              symbol: SYMBOL,
              quantity: 50,
              reservedQuantity,
              avgCostBasis: 90,
              currentPrice: PRICE,
              marketValue: 50 * PRICE,
              unrealizedPnL: 500,
              unrealizedPnLPercent: 11.11,
              priceStatus: 'live',
            },
          ],
          totalValue: 105_000,
          reservedCash: 0,
        } satisfies PlayerPortfolio,
        isLoading: false,
        error: null,
      } as unknown as ReturnType<typeof usePortfolio>);
    }

    it('caps a sell at the shares no order holds and says how many are held', () => {
      holdingWith(30);
      render(wrap(<TradeOrderDialog {...baseProps} />));
      fireEvent.click(screen.getByRole('button', { name: /^sell$/i }));

      expect(screen.getByText('Available 20 · 30 in orders')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /max 20/i })).toBeEnabled();
      expect(submitBtn()).toBeEnabled();
    });

    it('cannot sell a position whose shares are all in orders', () => {
      holdingWith(50);
      render(wrap(<TradeOrderDialog {...baseProps} />));
      fireEvent.click(screen.getByRole('button', { name: /^sell$/i }));

      expect(screen.getByText('Available 0 · 50 in orders')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /max 0/i })).toBeDisabled();
      expect(submitBtn()).toBeDisabled();
    });

    // The server keeps reserved ≤ owned; a row that breaks it must show the
    // impossible count rather than hide it, without offering a negative size.
    it('shows a broken reservation as it is but offers no negative size', () => {
      holdingWith(55);
      render(wrap(<TradeOrderDialog {...baseProps} />));
      fireEvent.click(screen.getByRole('button', { name: /^sell$/i }));

      expect(screen.getByText('Available -5 · 55 in orders')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /^max 0$/i })).toBeDisabled();
      expect(screen.getByRole('slider')).toHaveAttribute('max', '1');
      expect(submitBtn()).toBeDisabled();
    });

    it('reads as before when no order holds any shares', () => {
      holdingWith(0);
      render(wrap(<TradeOrderDialog {...baseProps} />));
      fireEvent.click(screen.getByRole('button', { name: /^sell$/i }));

      expect(screen.getByText('Held 50')).toBeInTheDocument();
      expect(screen.queryByText(/in orders/)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /max 50/i })).toBeEnabled();
    });
  });

  it('switches to GTC and submits with timeInForce=gtc', async () => {
    const user = userEvent.setup();
    render(wrap(<TradeOrderDialog {...baseProps} />));
    await selectPriceType(user, 'LIMIT');

    const limit = screen.getByLabelText(/limit price/i);
    fireEvent.change(limit, { target: { value: '95' } });

    await user.click(termButtons().gtc);
    await user.click(submitBtn());

    expect(placeMutate).toHaveBeenCalledWith(
      expect.objectContaining({ timeInForce: 'gtc' }),
    );
  });

  describe('sizing a buy at the price the server reserves', () => {
    function cash(cashBalance: number) {
      vi.mocked(usePortfolio).mockReturnValue({
        data: { cashBalance, holdings: [], totalValue: cashBalance, reservedCash: 0 } satisfies PlayerPortfolio,
        isLoading: false,
        error: null,
      } as unknown as ReturnType<typeof usePortfolio>);
    }

    it('offers no more than the limit price affords when the limit is above the quote', async () => {
      cash(10_000);
      const user = userEvent.setup();
      render(wrap(<TradeOrderDialog {...baseProps} />));
      await selectPriceType(user, 'LIMIT');
      fireEvent.change(screen.getByLabelText(/limit price/i), { target: { value: '125' } });

      expect(screen.getByRole('button', { name: /^max 80$/i })).toBeEnabled();
    });

    it('totals a limit buy at its limit price', async () => {
      cash(10_000);
      const user = userEvent.setup();
      render(wrap(<TradeOrderDialog {...baseProps} />));
      await selectPriceType(user, 'LIMIT');
      fireEvent.change(screen.getByLabelText(/limit price/i), { target: { value: '80' } });
      await user.click(quickFill('+10'));

      expect(screen.getByText('Price per share').parentElement).toHaveTextContent('$80.00');
      expect(screen.getByText('Total').parentElement).toHaveTextContent('$800.00');
      expect(screen.getByText(/cash held at your limit price/i)).toBeInTheDocument();
    });

    it('converts shares to an amount, and draws the allocation, at the limit price', async () => {
      cash(10_000);
      const user = userEvent.setup();
      render(wrap(<TradeOrderDialog {...baseProps} />));
      await selectPriceType(user, 'LIMIT');
      fireEvent.change(screen.getByLabelText(/limit price/i), { target: { value: '80' } });
      await user.click(quickFill('+10'));

      expect(screen.getByText('≈ Amount').nextElementSibling?.textContent).toBe('$800.00');
      expect(screen.getByTitle('AAPL 8.0%')).toBeInTheDocument();
      expect(screen.getByTitle('Cash 92.0%')).toBeInTheDocument();
    });

    it('projects the average cost after a limit buy at its limit, and values the position at the quote', async () => {
      const user = userEvent.setup();
      render(wrap(<TradeOrderDialog {...baseProps} />));
      await selectPriceType(user, 'LIMIT');
      fireEvent.change(screen.getByLabelText(/limit price/i), { target: { value: '80' } });
      await user.click(quickFill('+10'));

      // 50 held at $90, 10 more at $80.
      const row = (label: string) => screen.getAllByText(label).map((el) => el.nextElementSibling?.textContent);
      expect(row('Avg cost')).toEqual(['$90.00', '$88.33']);
      expect(row('Value')).toEqual(['$5,000.00', '$6,000.00']);
    });

    it('totals a market buy at the quote', async () => {
      cash(10_000);
      const user = userEvent.setup();
      render(wrap(<TradeOrderDialog {...baseProps} />));
      await user.click(quickFill('+10'));

      expect(screen.getByText('Total').parentElement).toHaveTextContent('$1,000.00');
      expect(screen.getByText(/estimate at current quote price/i)).toBeInTheDocument();
    });
  });

  // 50 shares held at a $100 quote.
  describe('estimating a sell', () => {
    it('estimates a limit sell at its limit, and says so', async () => {
      const user = userEvent.setup();
      render(wrap(<TradeOrderDialog {...baseProps} initialDirection="sell" />));
      await selectPriceType(user, 'LIMIT');
      fireEvent.change(screen.getByLabelText(/limit price/i), { target: { value: '125' } });
      await user.click(quickFill('+10'));

      expect(screen.getByText('Price per share').parentElement).toHaveTextContent('$125.00');
      expect(screen.getByText('Total').parentElement).toHaveTextContent('$1,250.00');
      expect(screen.getByText('≈ Amount').nextElementSibling?.textContent).toBe('$1,250.00');
      expect(screen.getByText(/estimate at your limit price or better/i)).toBeInTheDocument();
      // The shares left are still worth the market's price.
      const row = (label: string) =>
        screen.getAllByText(label, { selector: 'span' }).map((el) => el.nextElementSibling?.textContent);
      expect(row('Value')).toEqual(['$5,000.00', '$4,000.00']);
    });

    it('estimates a stop sell at the quote, since it sells at the market once triggered', async () => {
      const user = userEvent.setup();
      render(wrap(<TradeOrderDialog {...baseProps} initialDirection="sell" />));
      await selectPriceType(user, 'STOP');
      fireEvent.change(screen.getByLabelText(/stop price/i), { target: { value: '80' } });
      await user.click(quickFill('+10'));

      expect(screen.getByText('Total').parentElement).toHaveTextContent('$1,000.00');
      expect(screen.getByText(/estimate at current quote price/i)).toBeInTheDocument();
    });
  });

  describe('quick-fill quantity buttons', () => {
    it('jumps to the increment on the first press instead of adding to the default', async () => {
      const user = userEvent.setup();
      render(wrap(<TradeOrderDialog {...baseProps} />));
      expect(sharesInput()).toHaveValue(1);

      await user.click(quickFill('+25'));

      expect(sharesInput()).toHaveValue(25);
      expect(submitBtn()).toHaveTextContent(`Buy 25 ${SYMBOL}`);
    });

    it('typing a quantity counts as sizing the order, so the next press adds', async () => {
      const user = userEvent.setup();
      render(wrap(<TradeOrderDialog {...baseProps} />));

      // The typed value has to differ from the one on screen: React's value
      // tracker suppresses onChange for a no-op edit, which would leave the
      // order pristine and make this read as a false failure.
      fireEvent.change(sharesInput(), { target: { value: '3' } });
      await user.click(quickFill('+25'));

      expect(sharesInput()).toHaveValue(28);
    });

    it('restores the first-press behaviour when the dialog is reopened', async () => {
      const user = userEvent.setup();
      const { rerender } = render(wrap(<TradeOrderDialog {...baseProps} />));

      await user.click(quickFill('+25'));
      await user.click(quickFill('+25'));
      expect(sharesInput()).toHaveValue(50);

      rerender(wrap(<TradeOrderDialog {...baseProps} open={false} />));
      rerender(wrap(<TradeOrderDialog {...baseProps} open />));

      await user.click(quickFill('+25'));
      expect(sharesInput()).toHaveValue(25);
    });
  });

  // The dialog's wiring into the position view (whose own suite carries the
  // precedence rule). Live 101, REST quote 102, REST details 103, portfolio row 104.
  describe('current price', () => {
    // `at` holds when this browser received each source; without it every source is untimed.
    type Times = Record<'tickAt' | 'quoteAt' | 'detailsAt' | 'portfolioAt', number>;
    function seed({ live, quote, details }: { live: boolean; quote: boolean; details: boolean }, at?: Times) {
      useLiveStore.setState({
        pricesBySymbol: live ? { [SYMBOL]: { ...liveQuote, price: 101, ...(at && { observedAt: at.tickAt }) } } : {},
      });
      vi.mocked(useStockQuote).mockReturnValue({
        data: quote ? { ...liveQuote, price: 102 } : undefined,
        dataUpdatedAt: at?.quoteAt,
      } as unknown as ReturnType<typeof useStockQuote>);
      vi.mocked(useStockDetails).mockReturnValue({
        data: details ? { symbol: SYMBOL, price: 103, fetchedAt: liveQuote.fetchedAt } : undefined,
        dataUpdatedAt: at?.detailsAt,
      } as unknown as ReturnType<typeof useStockDetails>);
      vi.mocked(usePortfolio).mockReturnValue({
        dataUpdatedAt: at?.portfolioAt,
        data: {
          cashBalance: 100_000,
          holdings: [
            {
              symbol: SYMBOL,
              quantity: 50,
              reservedQuantity: 0,
              avgCostBasis: 90,
              currentPrice: 104,
              marketValue: 50 * 104,
              unrealizedPnL: 50 * 14,
              unrealizedPnLPercent: 15.56,
              priceStatus: 'live',
            },
          ],
          totalValue: 105_200,
          reservedCash: 0,
        } satisfies PlayerPortfolio,
      } as unknown as ReturnType<typeof usePortfolio>);
    }

    function pricePerShare() {
      return screen.getByText('Price per share').parentElement?.lastElementChild?.textContent;
    }

    it('prices the order at the REST quote over details when no tick has landed', () => {
      seed({ live: false, quote: true, details: true });
      render(wrap(<TradeOrderDialog {...baseProps} />));
      expect(pricePerShare()).toBe('$102.00');
    });

    it("falls back to the holding's server price before any quote loads", () => {
      seed({ live: false, quote: false, details: false });
      render(wrap(<TradeOrderDialog {...baseProps} />));
      expect(pricePerShare()).toBe('$104.00');
    });

    it('skips the REST quote fetch while the game socket is live and a tick prices the symbol', () => {
      seed({ live: true, quote: false, details: false });
      useConnectionStore.setState({ game: 'live' });
      render(wrap(<TradeOrderDialog {...baseProps} />));
      expect(vi.mocked(useStockQuote)).toHaveBeenLastCalledWith(SYMBOL, { enabled: false });
    });

    it('fetches the REST quote when no live tick has landed', () => {
      seed({ live: false, quote: false, details: false });
      useConnectionStore.setState({ game: 'live' });
      render(wrap(<TradeOrderDialog {...baseProps} />));
      expect(vi.mocked(useStockQuote)).toHaveBeenLastCalledWith(SYMBOL, { enabled: true });
    });

    // A tick kept through a reconnect stops moving; only the quote's poll can replace it.
    it.each(['idle', 'connecting', 'reconnecting', 'offline'] as const)(
      'fetches the REST quote while the game socket is %s, though a tick is kept',
      (game) => {
        seed({ live: true, quote: false, details: false });
        useConnectionStore.setState({ game });
        render(wrap(<TradeOrderDialog {...baseProps} />));
        expect(vi.mocked(useStockQuote)).toHaveBeenLastCalledWith(SYMBOL, { enabled: true });
      },
    );

    describe('while the game socket is not live', () => {
      it.each([
        { name: 'a quote refetched after the kept tick', at: { tickAt: 1_000, quoteAt: 61_000, detailsAt: 500, portfolioAt: 500 }, price: '$102.00' },
        { name: 'details fetched after the kept tick', at: { tickAt: 1_000, quoteAt: 500, detailsAt: 61_000, portfolioAt: 500 }, price: '$103.00' },
        { name: 'a portfolio refetched after the kept tick', at: { tickAt: 1_000, quoteAt: 500, detailsAt: 500, portfolioAt: 61_000 }, price: '$104.00' },
        { name: 'the tick, when nothing arrived since', at: { tickAt: 61_000, quoteAt: 1_000, detailsAt: 1_000, portfolioAt: 1_000 }, price: '$101.00' },
      ])('prices the ticket from $name', ({ at, price }) => {
        seed({ live: true, quote: true, details: true }, at);
        useConnectionStore.setState({ game: 'reconnecting' });
        render(wrap(<TradeOrderDialog {...baseProps} />));
        expect(pricePerShare()).toBe(price);
      });
    });
  });

  // A holding carried at cost has no market price. Nothing may size, estimate
  // or draw an allocation from its cost basis.
  describe('a symbol with no market price', () => {
    function unpricedHolding(
      others: PlayerPortfolio['holdings'] = [],
      priceStatus: 'live' | 'unavailable' = 'unavailable',
    ) {
      useLiveStore.setState({ pricesBySymbol: {} });
      vi.mocked(useStockQuote).mockReturnValue({ data: undefined } as unknown as ReturnType<typeof useStockQuote>);
      vi.mocked(useStockDetails).mockReturnValue({
        data: { symbol: SYMBOL, companyName: 'Apple Inc.' },
      } as unknown as ReturnType<typeof useStockDetails>);
      vi.mocked(usePortfolio).mockReturnValue({
        data: {
          cashBalance: 100_000,
          holdings: [
            {
              symbol: SYMBOL,
              quantity: 50,
              reservedQuantity: 0,
              avgCostBasis: 90,
              currentPrice: 90,
              marketValue: 4_500,
              unrealizedPnL: 0,
              unrealizedPnLPercent: 0,
              priceStatus,
            },
            ...others,
          ],
          totalValue: 104_500,
          reservedCash: 0,
        } satisfies PlayerPortfolio,
      } as unknown as ReturnType<typeof usePortfolio>);
    }

    function summary(label: string) {
      return screen.getByText(label).parentElement?.lastElementChild?.textContent;
    }

    it('shows no price, only a dash and why', () => {
      unpricedHolding();
      render(wrap(<TradeOrderDialog {...baseProps} />));
      expect(screen.getByText('No quote')).toBeInTheDocument();
      // The cost basis appears only under its own name.
      expect(screen.getByText('$90.00').previousElementSibling?.textContent).toBe('Avg cost');
      expect(summary('Price per share')).toBe('—');
      expect(summary('Total')).toBe('—*');
      expect(screen.getByText('≈ Amount').nextElementSibling?.textContent).toBe('—');
    });

    it('cannot size or submit a buy', () => {
      unpricedHolding();
      render(wrap(<TradeOrderDialog {...baseProps} />));
      expect(screen.getByRole('button', { name: /^max 0$/i })).toBeDisabled();
      expect(submitBtn()).toBeDisabled();
    });

    // The server reserves a limit buy at its limit and needs no quote to take it.
    it('sizes, totals and submits a limit buy at its limit', async () => {
      unpricedHolding();
      const user = userEvent.setup();
      render(wrap(<TradeOrderDialog {...baseProps} />));
      await selectPriceType(user, 'LIMIT');
      fireEvent.change(screen.getByLabelText(/limit price/i), { target: { value: '80' } });
      await user.click(quickFill('+10'));

      expect(screen.getByRole('button', { name: /^max 1250$/i })).toBeEnabled();
      expect(summary('Price per share')).toBe('$80.00');
      expect(summary('Total')).toBe('$800.00*');
      expect(screen.getByText('≈ Amount').nextElementSibling?.textContent).toBe('$800.00');
      // No market price to measure the limit against.
      expect(screen.queryByText(/vs last/)).toBeNull();
      expect(submitBtn()).toBeEnabled();
      await user.click(submitBtn());
      expect(placeMutate).toHaveBeenCalledWith(
        expect.objectContaining({ orderType: 'limit', limitPrice: 80, quantity: 10 }),
      );
    });

    it('sizes a stop buy at its stop, but cannot send it with nothing to judge the stop against', async () => {
      unpricedHolding();
      const user = userEvent.setup();
      render(wrap(<TradeOrderDialog {...baseProps} />));
      await selectPriceType(user, 'STOP');
      fireEvent.change(screen.getByLabelText(/stop price/i), { target: { value: '125' } });

      expect(screen.getByRole('button', { name: /^max 800$/i })).toBeEnabled();
      expect(screen.getByText('No current price to check this against')).toBeInTheDocument();
      expect(submitBtn()).toBeDisabled();
    });

    it('projects the cost after a limit buy, but values neither position', async () => {
      unpricedHolding();
      const user = userEvent.setup();
      render(wrap(<TradeOrderDialog {...baseProps} />));
      await selectPriceType(user, 'LIMIT');
      fireEvent.change(screen.getByLabelText(/limit price/i), { target: { value: '80' } });
      await user.click(quickFill('+10'));

      // 50 held at $90, 10 more at $80.
      const row = (label: string) => screen.getAllByText(label).map((el) => el.nextElementSibling?.textContent);
      expect(row('Avg cost')).toEqual(['$90.00', '$88.33']);
      expect(row('Value')).toEqual(['—', '—']);
      expect(screen.queryByText('Portfolio after this trade')).toBeNull();
    });

    it('cannot size a bracket buy with a market entry', async () => {
      unpricedHolding();
      const user = userEvent.setup();
      render(wrap(<TradeOrderDialog {...baseProps} />));
      await selectPriceType(user, 'BRACKET');
      fireEvent.change(screen.getByLabelText(/take profit/i), { target: { value: '110' } });
      fireEvent.change(screen.getByLabelText(/stop loss/i), { target: { value: '80' } });

      expect(screen.getByRole('button', { name: /^max 0$/i })).toBeDisabled();
      expect(submitBtn()).toBeDisabled();
    });

    it('shows the shares a market sell leaves, though it prices nothing', async () => {
      unpricedHolding();
      const user = userEvent.setup();
      render(wrap(<TradeOrderDialog {...baseProps} />));
      fireEvent.click(screen.getByRole('button', { name: /^sell$/i }));
      await user.click(quickFill('+10'));

      const row = (label: string) =>
        screen.getAllByText(label, { selector: 'span' }).map((el) => el.nextElementSibling?.textContent);
      expect(row('Shares')).toEqual(['50', '40']);
      expect(row('Avg cost')).toEqual(['$90.00', '$90.00']);
      expect(row('Value')).toEqual(['—', '—']);
    });

    it('draws no allocation and no position values', () => {
      unpricedHolding();
      render(wrap(<TradeOrderDialog {...baseProps} />));
      expect(screen.queryByText('Portfolio after this trade')).toBeNull();
      expect(screen.getAllByText('Value').map((el) => el.nextElementSibling?.textContent)).toEqual(['—', '—']);
    });

    // As when the dialog's own quote request fails: shares size a sell, and
    // the server answers a market sell it cannot price with 502 or 429.
    it('still sizes a sell from the shares owned', () => {
      unpricedHolding();
      render(wrap(<TradeOrderDialog {...baseProps} />));
      fireEvent.click(screen.getByRole('button', { name: /^sell$/i }));
      expect(screen.getByRole('button', { name: /^max 50$/i })).toBeEnabled();
      expect(submitBtn()).toBeEnabled();
      expect(summary('Total')).toBe('—*');
    });

    it('prices the order again once a quote lands, but not the allocation', () => {
      unpricedHolding();
      vi.mocked(useStockQuote).mockReturnValue({ data: liveQuote } as unknown as ReturnType<typeof useStockQuote>);
      render(wrap(<TradeOrderDialog {...baseProps} />));
      expect(summary('Price per share')).toBe('$100.00');
      expect(screen.queryByText('No quote')).toBeNull();
      expect(screen.getByRole('button', { name: /^max 1000$/i })).toBeEnabled();
      // The server's total still carries this holding at cost.
      expect(screen.queryByText('Portfolio after this trade')).toBeNull();
    });

    it('draws no allocation while another holding is carried at cost', () => {
      const nvdaAtCost = {
        symbol: 'NVDA',
        quantity: 1,
        reservedQuantity: 0,
        avgCostBasis: 900,
        currentPrice: 900,
        marketValue: 900,
        unrealizedPnL: 0,
        unrealizedPnLPercent: 0,
        priceStatus: 'unavailable' as const,
      };
      unpricedHolding([nvdaAtCost], 'live');
      render(wrap(<TradeOrderDialog {...baseProps} />));
      // AAPL itself is quoted at $90; only NVDA is carried at cost.
      expect(summary('Price per share')).toBe('$90.00');
      expect(screen.queryByText('Portfolio after this trade')).toBeNull();
    });
  });

  it('labels a delayed price', () => {
    useLiveStore.setState({ pricesBySymbol: { [SYMBOL]: { ...liveQuote, stale: true } } });
    render(wrap(<TradeOrderDialog {...baseProps} />));
    expect(screen.getByText('Delayed').className).toMatch(/text-loss/);
  });
});
