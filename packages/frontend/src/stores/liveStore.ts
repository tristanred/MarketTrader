import { create } from 'zustand';
import type { StockQuote } from '@markettrader/shared';

const HISTORY_LIMIT = 200;

export interface PriceTick {
  time: number;
  price: number;
}

interface LiveState {
  /** Most recent quote per symbol (from WS price_update). */
  pricesBySymbol: Record<string, StockQuote>;
  /** Ring buffer of recent ticks per symbol — used by StockChart. */
  historyBySymbol: Record<string, PriceTick[]>;

  applyPriceUpdate: (quotes: StockQuote[]) => void;
  reset: () => void;
}

export const useLiveStore = create<LiveState>((set) => ({
  pricesBySymbol: {},
  historyBySymbol: {},

  applyPriceUpdate: (quotes) =>
    set((s) => {
      const nextPrices = { ...s.pricesBySymbol };
      const nextHistory = { ...s.historyBySymbol };
      const now = Math.floor(Date.now() / 1000);
      for (const q of quotes) {
        nextPrices[q.symbol] = q;
        const prev = nextHistory[q.symbol] ?? [];
        const updated = [...prev, { time: now, price: q.price }];
        nextHistory[q.symbol] = updated.length > HISTORY_LIMIT ? updated.slice(-HISTORY_LIMIT) : updated;
      }
      return { pricesBySymbol: nextPrices, historyBySymbol: nextHistory };
    }),

  reset: () => set({ pricesBySymbol: {}, historyBySymbol: {} }),
}));
