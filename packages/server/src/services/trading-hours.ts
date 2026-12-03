import type { MarketState, StockQuote } from '@markettrader/shared';
import { sessionWindowAt } from './market-calendar.js';

/**
 * Whether the market-hours policy treats `state` as open for trading. Regular
 * hours always count; PRE and POST count only when `includeExtended` is set
 * (the live `MARKET_HOURS_INCLUDE_EXTENDED` option).
 */
export function isTradingOpen(state: MarketState, includeExtended: boolean): boolean {
  if (state === 'REGULAR') return true;
  if (!includeExtended) return false;
  return state === 'PRE' || state === 'POST';
}

/** Options shared by the two services that fill resting orders from a worker tick. */
export interface FillOptions {
  /**
   * Whether a fetched quote may fill an order right now. Omitted means any quote
   * may; the worker passes {@link hasSessionPrice} bound to the open session.
   */
  canFill?: (quote: StockQuote) => boolean;
}

/**
 * Whether `quote` can fill an order while the market is in `state`. The regular
 * session takes any quote. Any other session needs a price printed in it:
 * of that session when the provider names one, and no older than the session's
 * start on the schedule. Without this, an extended-hours fill would use the
 * last regular close — a price a player can already see is out of date.
 */
export function hasSessionPrice(
  quote: Pick<StockQuote, 'priceAt' | 'priceSession'>,
  state: MarketState,
  now: Date = new Date(),
): boolean {
  if (state === 'REGULAR') return true;
  if (quote.priceSession !== undefined && quote.priceSession !== state) return false;
  if (quote.priceAt === undefined) return false;
  const window = sessionWindowAt(now);
  if (window.state === 'CLOSED') return false;
  return Date.parse(quote.priceAt) >= window.start.getTime();
}
