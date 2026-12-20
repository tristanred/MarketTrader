import type { StockQuote, WsServerEvent } from '@markettrader/shared';
import { describe } from 'vitest';
import { useLiveStore } from '@/stores/liveStore';
import { bench } from './bench';
import { benchOptions } from './options';
import { cents, keep, mulberry32, requireInput } from './support';

// liveStore's own HISTORY_LIMIT, which it does not export. `fillHistory` throws
// if the store trims anywhere else.
const HISTORY_LIMIT = 200;

function buildQuotes(count: number): StockQuote[] {
  const random = mulberry32(count);
  return Array.from({ length: count }, (_, i): StockQuote => {
    const open = cents(20 + random() * 400);
    const price = cents(open * (0.97 + random() * 0.06));
    return {
      symbol: `SYM${i}`,
      price,
      change: cents(price - open),
      changePercent: cents(((price - open) / open) * 100),
      fetchedAt: '2026-06-01T14:30:05.000Z',
      marketState: 'REGULAR',
      volume: Math.floor(random() * 50_000_000),
      open,
      high: cents(Math.max(open, price) * 1.01),
      low: cents(Math.min(open, price) * 0.99),
    };
  });
}

const quotes10 = buildQuotes(10);
const quotes50 = buildQuotes(50);
const frame50 = JSON.stringify({ event: 'price_update', data: quotes50 } satisfies WsServerEvent);

/**
 * Leaves the store holding exactly `quotes`, each symbol's history at its
 * limit, so the next update appends and trims as it does in a long session.
 */
function fillHistory(quotes: StockQuote[]): void {
  useLiveStore.getState().reset();
  // One push past the limit: a store that trimmed later, or not at all, ends at another length.
  for (let i = 0; i <= HISTORY_LIMIT; i++) useLiveStore.getState().applyPriceUpdate(quotes);
  const { pricesBySymbol, historyBySymbol } = useLiveStore.getState();
  requireInput(Object.keys(pricesBySymbol).length === quotes.length, `the store holds ${quotes.length} symbols`);
  requireInput(
    quotes.every((q) => historyBySymbol[q.symbol]?.length === HISTORY_LIMIT),
    `every history is at its ${HISTORY_LIMIT}-tick limit`,
  );
}

fillHistory(quotes50);
const parsedOnce = JSON.parse(frame50) as WsServerEvent;
requireInput(
  parsedOnce.event === 'price_update' && parsedOnce.data.length === quotes50.length,
  'the frame is a price_update carrying 50 quotes',
);

// `setup` is tinybench's hook, run before a row's warmup and again before its
// timed run. A row cannot reset the store itself without timing the reset, and
// a Vitest `beforeEach` runs once per row, not before each of the two.
describe('liveStore: applyPriceUpdate, every history at its 200-tick limit', () => {
  bench(
    '10 quotes',
    () => useLiveStore.getState().applyPriceUpdate(quotes10),
    benchOptions({ setup: () => fillHistory(quotes10) }),
  );
  bench(
    '50 quotes',
    () => useLiveStore.getState().applyPriceUpdate(quotes50),
    benchOptions({ setup: () => fillHistory(quotes50) }),
  );
});

describe('liveStore: a price_update frame as useGameSocket handles it', () => {
  bench('JSON.parse alone, 50 quotes', () => keep(JSON.parse(frame50)), benchOptions());
  bench(
    'JSON.parse then applyPriceUpdate, 50 quotes',
    () => {
      const parsed = JSON.parse(frame50) as WsServerEvent;
      if (parsed.event !== 'price_update') throw new Error('the frame is not a price_update');
      useLiveStore.getState().applyPriceUpdate(parsed.data);
    },
    benchOptions({ setup: () => fillHistory(quotes50) }),
  );
});
