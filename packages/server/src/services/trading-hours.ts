import type { MarketState, MarketStatusResult, StockQuote } from '@markettrader/shared';
import type { ConfigReader } from '../config/runtime-config.js';
import type { SessionPolicy } from './market-calendar.js';

export type { SessionPolicy };

/** The live {@link SessionPolicy}. Read it per use, so an admin override applies at once. */
export function sessionPolicy(config: ConfigReader): SessionPolicy {
  return {
    includeExtended: config.get('MARKET_HOURS_INCLUDE_EXTENDED'),
    includeOvernight: config.get('MARKET_HOURS_INCLUDE_OVERNIGHT'),
  };
}

/**
 * Whether the market-hours policy treats `state` as open for trading. Regular
 * hours always count; PRE and POST need `includeExtended`, and OVERNIGHT needs
 * `includeOvernight` as well. Yahoo's `PREPRE`/`POSTPOST` never count.
 */
export function isTradingOpen(state: MarketState, policy: SessionPolicy): boolean {
  if (state === 'REGULAR') return true;
  if (!policy.includeExtended) return false;
  if (state === 'OVERNIGHT') return policy.includeOvernight;
  return state === 'PRE' || state === 'POST';
}

/** What the order sweep (`sweepOpenOrders`) is told about the quotes it may fill at. */
export interface FillOptions {
  /**
   * Whether a fetched quote may fill an order right now. Omitted means any quote
   * may; the worker passes {@link hasSessionPrice} bound to the open session.
   */
  canFill?: (quote: StockQuote) => boolean;
}

/**
 * Whether `quote` can fill an order under `status`. The regular session takes
 * any quote. Any other session needs a price printed in it: of that session
 * when the provider names one, and no older than the session's start. Without
 * this, an extended-hours fill would use the last regular close — a price a
 * player can already see is out of date. A status that does not say when its
 * session began cannot prove a price is from it, so nothing fills.
 */
export function hasSessionPrice(
  quote: Pick<StockQuote, 'priceAt' | 'priceSession'>,
  status: Pick<MarketStatusResult, 'state' | 'sessionStart'>,
): boolean {
  if (status.state === 'REGULAR') return true;
  if (quote.priceSession !== undefined && quote.priceSession !== status.state) return false;
  if (quote.priceAt === undefined || status.sessionStart === undefined) return false;
  return Date.parse(quote.priceAt) >= Date.parse(status.sessionStart);
}
