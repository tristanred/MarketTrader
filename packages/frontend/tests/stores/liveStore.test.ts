import { describe, it, expect, beforeEach } from 'vitest';
import { useLiveStore } from '@/stores/liveStore';

describe('liveStore price ticks', () => {
  beforeEach(() => useLiveStore.getState().reset());

  it('keeps the session each tick was printed in', () => {
    const quote = { symbol: 'AAPL', change: 0, changePercent: 0, fetchedAt: '2026-12-08T23:00:00Z' };

    useLiveStore.getState().applyPriceUpdate([{ ...quote, price: 100, priceSession: 'REGULAR' }]);
    useLiveStore.getState().applyPriceUpdate([{ ...quote, price: 105, priceSession: 'POST' }]);
    useLiveStore.getState().applyPriceUpdate([{ ...quote, price: 106 }]);

    const ticks = useLiveStore.getState().historyBySymbol.AAPL ?? [];
    expect(ticks.map((t) => [t.price, t.priceSession])).toEqual([
      [100, 'REGULAR'],
      [105, 'POST'],
      [106, undefined],
    ]);
  });
});
