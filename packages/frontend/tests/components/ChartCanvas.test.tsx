import { render } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const createChart = vi.fn();
const seriesUpdate = vi.fn();
const market = vi.hoisted(() => ({
  status: undefined as { state: string; tradingOpen: boolean } | undefined,
}));

// A callable proxy that answers every property access and call with itself, so
// ChartCanvas can drive the chart API without a real canvas. `update` — how a
// live tick reaches a series — is the one call the tests look at.
const stub: unknown = new Proxy(function () {}, {
  get: (_target, prop) => (prop === 'update' ? seriesUpdate : stub),
  apply: () => stub,
});

vi.mock('lightweight-charts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('lightweight-charts')>();
  return {
    ...actual,
    createChart: (...args: unknown[]) => {
      createChart(...args);
      return stub;
    },
    createSeriesMarkers: () => stub,
  };
});
vi.mock('@/api/stocks', () => ({ useStockHistory: () => ({ data: undefined }) }));
vi.mock('@/api/market-status', () => ({ useMarketStatus: () => ({ data: market.status }) }));
vi.mock('@/api/trades', () => ({
  useTradeHistory: () => ({ data: undefined }),
  usePortfolio: () => ({ data: undefined }),
}));

import { ChartCanvas } from '@/components/StockChart';
import { useChartPrefsStore } from '@/stores/chartPrefsStore';
import { useLiveStore, type PriceTick } from '@/stores/liveStore';

beforeEach(() => {
  createChart.mockReset();
  seriesUpdate.mockReset();
  market.status = undefined;
  useLiveStore.getState().reset();
});

describe('ChartCanvas live ticks', () => {
  const TICKS: PriceTick[] = [
    { time: 1_000, price: 100, priceSession: 'REGULAR' },
    { time: 1_005, price: 105, priceSession: 'POST' },
    { time: 1_010, price: 106, priceSession: 'POST' },
  ];

  function drawnPrices(status: { state: string; tradingOpen: boolean } | undefined): number[] {
    market.status = status;
    useChartPrefsStore.setState({ type: 'line' });
    useLiveStore.setState({ historyBySymbol: { AAPL: TICKS } });
    render(<ChartCanvas symbol="AAPL" range="1d" />);
    return seriesUpdate.mock.calls.map(([point]) => (point as { value: number }).value);
  }

  it('draws the ticks printed in the open extended session, not the echoed regular close', () => {
    expect(drawnPrices({ state: 'POST', tradingOpen: true })).toEqual([105, 106]);
  });

  it('draws regular-session ticks during the regular session', () => {
    expect(drawnPrices({ state: 'REGULAR', tradingOpen: true })).toEqual([100]);
  });

  it('draws nothing while the session does not count as open', () => {
    expect(drawnPrices({ state: 'POST', tradingOpen: false })).toEqual([]);
    expect(drawnPrices(undefined)).toEqual([]);
  });
});

describe('ChartCanvas wheel handling', () => {
  it('zooms and pans on the mouse wheel by default', () => {
    render(<ChartCanvas symbol="AAPL" range="1d" />);
    const options = createChart.mock.calls[0]?.[1];
    expect(options.handleScroll?.mouseWheel).not.toBe(false);
    expect(options.handleScale?.mouseWheel).not.toBe(false);
  });

  it('leaves the wheel to the page when wheel zoom is off', () => {
    render(<ChartCanvas symbol="AAPL" range="1d" wheelZoom={false} />);
    const options = createChart.mock.calls[0]?.[1];
    expect(options.handleScroll).toMatchObject({ mouseWheel: false });
    expect(options.handleScale).toMatchObject({ mouseWheel: false });
  });
});
