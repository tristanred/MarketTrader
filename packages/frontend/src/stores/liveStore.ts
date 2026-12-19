import { create } from 'zustand';
import type { PriceSession, StockQuote } from '@markettrader/shared';

const HISTORY_LIMIT = 200;

export interface PriceTick {
  time: number;
  price: number;
  /** Session the price was printed in, when the server says; the chart drops ticks from a session that is not open. */
  priceSession?: PriceSession;
}

/** A WS price_update quote, stamped with when this browser applied it. */
export type LiveQuote = StockQuote & {
  /** Epoch ms of `applyPriceUpdate`; set by every frame, optional only for seeded state. */
  observedAt?: number;
};

interface LiveState {
  /** Most recent quote per symbol (from WS price_update). */
  pricesBySymbol: Record<string, LiveQuote>;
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
      const observedAt = Date.now();
      const now = Math.floor(observedAt / 1000);
      for (const q of quotes) {
        nextPrices[q.symbol] = { ...q, observedAt };
        const prev = nextHistory[q.symbol] ?? [];
        const tick: PriceTick = {
          time: now,
          price: q.price,
          ...(q.priceSession && { priceSession: q.priceSession }),
        };
        const updated = [...prev, tick];
        nextHistory[q.symbol] = updated.length > HISTORY_LIMIT ? updated.slice(-HISTORY_LIMIT) : updated;
      }
      return { pricesBySymbol: nextPrices, historyBySymbol: nextHistory };
    }),

  reset: () => set({ pricesBySymbol: {}, historyBySymbol: {} }),
}));
