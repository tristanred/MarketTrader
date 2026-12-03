import type { MarketState, MarketStatusResponse, PriceSession } from '@markettrader/shared';

/**
 * The parts of `/market/status` the UI decides on. `tradingOpen` is optional
 * only so a bundle talking to an older server still reads the regular session.
 */
export type MarketStatusView = Pick<MarketStatusResponse, 'state'> &
  Partial<Pick<MarketStatusResponse, 'tradingOpen'>>;

/** Status-strip label for the running session. Unknown and night-gap states read as closed. */
export function marketSessionLabel(state: MarketState | undefined): string {
  switch (state) {
    case 'REGULAR':
      return 'MARKET OPEN';
    case 'PRE':
      return 'PRE-MARKET';
    case 'POST':
      return 'AFTER HOURS';
    case 'OVERNIGHT':
      return 'NIGHT SESSION';
    default:
      return 'MARKET CLOSED';
  }
}

/** How a price printed outside the regular session is tagged next to it. */
export const EXTENDED_SESSION_LABELS: Record<Exclude<PriceSession, 'REGULAR'>, string> = {
  PRE: 'Pre-market',
  POST: 'After hours',
  OVERNIGHT: 'Overnight',
};

/** Whether the running session counts as open for trading on this server. */
export function isTradingOpen(status: MarketStatusView | undefined): boolean {
  if (!status) return false;
  return status.tradingOpen ?? status.state === 'REGULAR';
}

/**
 * Whether a live price tick extends the chart. Outside the regular session the
 * server keeps echoing the last regular close until a stock trades again, so a
 * tick counts only if it was printed in the session that is open.
 */
export function isLiveTick(
  tickSession: PriceSession | undefined,
  status: MarketStatusView | undefined,
): boolean {
  return isTradingOpen(status) && (tickSession ?? 'REGULAR') === status?.state;
}

const SESSION_PHRASES: Partial<Record<MarketState, string>> = {
  PRE: 'pre-market',
  POST: 'after hours',
  OVERNIGHT: 'overnight',
};

/**
 * Why a market order was queued instead of filled, for the confirmation toast:
 * the market is closed, or a session is open but `symbol` has no price in it yet.
 */
export function queuedOrderNote(symbol: string, status: MarketStatusView | undefined): string {
  const phrase = status && isTradingOpen(status) ? SESSION_PHRASES[status.state] : undefined;
  if (!phrase) return 'Order will execute at next market open';
  return `${symbol} has not traded ${phrase} yet. Order will execute when it does`;
}
