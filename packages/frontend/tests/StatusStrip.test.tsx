import { act, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { StatusStrip } from '@/components/shell/StatusStrip';
import { INDICES_QUERY_KEY, INDICES_UNAVAILABLE_QUERY_KEY } from '@/hooks/useIndicesSocket';
import { SelectedSymbolProvider } from '@/contexts/SelectedSymbolContext';
import { useConnectionStore } from '@/stores/connectionStore';
import type { IndexQuote, MarketStatusResponse } from '@markettrader/shared';
import type React from 'react';

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    qc,
    ui: (
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <SelectedSymbolProvider>{ui}</SelectedSymbolProvider>
        </MemoryRouter>
      </QueryClientProvider>
    ),
  };
}

describe('StatusStrip', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-15T14:23:08-04:00'));
    useConnectionStore.setState({ game: 'idle', global: 'idle', retryNonce: 0 });
  });
  afterEach(() => vi.useRealTimers());

  it('renders MARKET OPEN/CLOSED indicator, ticking ET clock, and a LIVE pill', () => {
    const { ui } = wrap(<StatusStrip />);
    render(ui);
    expect(screen.getByText(/MARKET (OPEN|CLOSED)/)).toBeInTheDocument();
    expect(screen.getByText(/\d{2}:\d{2}:\d{2}/)).toBeInTheDocument();
    expect(screen.getByText('LIVE')).toBeInTheDocument();
  });

  it.each([
    ['REGULAR', true, 'MARKET OPEN'],
    ['PRE', true, 'PRE-MARKET'],
    ['POST', true, 'AFTER HOURS'],
    ['OVERNIGHT', true, 'NIGHT SESSION'],
    ['CLOSED', false, 'MARKET CLOSED'],
  ] as const)('labels the %s session and lights the dot when trading is open', (state, tradingOpen, label) => {
    const { qc, ui } = wrap(<StatusStrip />);
    qc.setQueryData<MarketStatusResponse>(['market', 'status'], {
      state,
      tradingOpen,
      asOf: '2026-05-15T18:23:08Z',
      source: 'static',
    });
    render(ui);

    const pill = screen.getByText(label);
    expect(pill.querySelector('.animate-pulse-dot') !== null).toBe(tradingOpen);
  });

  it('names the session but leaves the dot off when it does not count as open', () => {
    const { qc, ui } = wrap(<StatusStrip />);
    qc.setQueryData<MarketStatusResponse>(['market', 'status'], {
      state: 'POST',
      tradingOpen: false,
      asOf: '2026-05-15T21:23:08Z',
      source: 'static',
    });
    render(ui);

    expect(screen.getByText('AFTER HOURS').querySelector('.animate-pulse-dot')).toBeNull();
  });

  it('renders index quotes from the React Query cache', () => {
    const { qc, ui } = wrap(<StatusStrip />);
    qc.setQueryData<IndexQuote[]>(INDICES_QUERY_KEY, [
      { symbol: '^GSPC', last: 5284.12, changeAbs: 16.83, changePct: 0.32 },
      { symbol: '^IXIC', last: 16742.39, changeAbs: 84.7, changePct: 0.51 },
      { symbol: '^DJI', last: 39118.86, changeAbs: -31.5, changePct: -0.08 },
    ]);
    render(ui);
    expect(screen.getByText('^GSPC')).toBeInTheDocument();
    expect(screen.getByText('5,284.12')).toBeInTheDocument();
    expect(screen.getByText('+0.32%')).toBeInTheDocument();
    expect(screen.getByText('−0.08%')).toBeInTheDocument(); // unicode minus
  });

  it('normalizes a tiny negative change to 0.00% (no "−0.00%")', () => {
    const { qc, ui } = wrap(<StatusStrip />);
    qc.setQueryData<IndexQuote[]>(INDICES_QUERY_KEY, [
      { symbol: '^GSPC', last: 5284.12, changeAbs: -0.01, changePct: -0.002 },
    ]);
    render(ui);
    expect(screen.getByText('0.00%')).toBeInTheDocument();
    expect(screen.queryByText('−0.00%')).not.toBeInTheDocument();
  });

  it('renders INDICES UNAVAILABLE when the cache holds an unavailable payload', () => {
    const { qc, ui } = wrap(<StatusStrip />);
    qc.setQueryData(INDICES_QUERY_KEY, []);
    qc.setQueryData(INDICES_UNAVAILABLE_QUERY_KEY, true);
    render(ui);
    expect(screen.getByText(/INDICES UNAVAILABLE/i)).toBeInTheDocument();
  });

  it('shows DAY n / N + game name when given gameContext', () => {
    const { ui } = wrap(
      <StatusStrip
        gameContext={{ name: 'Friday Night', status: 'active', dayCurrent: 4, dayTotal: 14, gameId: 'g1' }}
      />,
    );
    render(ui);
    expect(screen.getByText(/DAY 4 \/ 14/)).toBeInTheDocument();
    expect(screen.getByText(/Friday Night/)).toBeInTheDocument();
  });

  it('says NOT STARTED instead of a day count before the game starts', () => {
    const { ui } = wrap(
      <StatusStrip
        gameContext={{ name: 'Friday Night', status: 'pending', dayCurrent: 1, dayTotal: 14, gameId: 'g1' }}
      />,
    );
    render(ui);
    expect(screen.getByText(/NOT STARTED/)).toBeInTheDocument();
    expect(screen.getByText(/Friday Night/)).toBeInTheDocument();
    expect(screen.queryByText(/DAY 1/)).not.toBeInTheDocument();
  });

  it('says ENDED instead of a day count once the game is over', () => {
    const { ui } = wrap(
      <StatusStrip
        gameContext={{ name: 'Friday Night', status: 'ended', dayCurrent: 14, dayTotal: 14, gameId: 'g1' }}
      />,
    );
    render(ui);
    expect(screen.getByText(/ENDED · Friday Night/)).toBeInTheDocument();
    expect(screen.queryByText(/DAY 14/)).not.toBeInTheDocument();
  });

  it('replaces the LIVE pill with RECONNECTING while a socket is backing off', () => {
    useConnectionStore.setState({ global: 'reconnecting' });
    const { ui } = wrap(<StatusStrip />);
    render(ui);
    expect(screen.getByText('RECONNECTING')).toBeInTheDocument();
    expect(screen.queryByText('LIVE')).not.toBeInTheDocument();
  });

  it('offers a retry button once a socket has given up', () => {
    useConnectionStore.setState({ global: 'offline' });
    const { ui } = wrap(<StatusStrip />);
    render(ui);

    const button = screen.getByRole('button', { name: /reconnect/i });
    act(() => button.click());

    expect(useConnectionStore.getState().retryNonce).toBe(1);
  });
});
