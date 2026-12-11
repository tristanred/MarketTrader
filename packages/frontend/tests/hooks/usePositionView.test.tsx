import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PlayerPortfolio, StockQuote } from '@markettrader/shared';
import { useLiveStore } from '@/stores/liveStore';
import { usePositionView } from '@/hooks/usePositionView';

const PORTFOLIO: PlayerPortfolio = {
  cashBalance: 0,
  holdings: [
    {
      symbol: 'AAPL',
      quantity: 10,
      reservedQuantity: 0,
      avgCostBasis: 100,
      currentPrice: 104,
      marketValue: 1_040,
      unrealizedPnL: 40,
      unrealizedPnLPercent: 4,
      priceStatus: 'live',
    },
  ],
  totalValue: 1_040,
  reservedCash: 0,
};

function tick(symbol: string, price: number): StockQuote {
  return { symbol, price, change: 0, changePercent: 0, fetchedAt: '2026-05-14T00:00:00Z' };
}

describe('usePositionView', () => {
  beforeEach(() => {
    useLiveStore.setState({ pricesBySymbol: {} });
  });

  it("joins the symbol's live tick with its holding", () => {
    const { result } = renderHook(() => usePositionView('AAPL', { portfolio: PORTFOLIO, quote: 102 }));
    expect(result.current.price).toEqual({ value: 102, source: 'quote' });

    act(() => useLiveStore.getState().applyPriceUpdate([tick('AAPL', 110)]));
    expect(result.current.price).toEqual({ value: 110, source: 'live' });
    expect(result.current.position?.marketValue).toBe(1_100);
  });

  it("does not re-render on another symbol's tick", () => {
    let renders = 0;
    renderHook(() => {
      renders += 1;
      return usePositionView('AAPL', { portfolio: PORTFOLIO });
    });
    const before = renders;
    act(() => useLiveStore.getState().applyPriceUpdate([tick('NVDA', 900)]));
    expect(renders).toBe(before);
  });

  it('has neither price nor position without a symbol', () => {
    const { result } = renderHook(() => usePositionView(null, { portfolio: PORTFOLIO }));
    expect(result.current).toEqual({ price: null, position: null });
  });
});
