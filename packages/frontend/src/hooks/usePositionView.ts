import { useMemo } from 'react';
import type { PlayerPortfolio, StockQuote } from '@markettrader/shared';
import { useLiveStore } from '@/stores/liveStore';
import {
  derivePositionView,
  findHolding,
  holdingsAtCost,
  liveTotalValue,
  type PositionView,
  type QuotedPrice,
} from '@/lib/positionView';

/**
 * The live tick's price for one symbol. Selects a primitive, so a tick on
 * another symbol does not re-render the caller.
 */
export function useLivePrice(symbol: string | null | undefined): number | undefined {
  return useLiveStore((s) => (symbol ? s.pricesBySymbol[symbol]?.price : undefined));
}

/**
 * The live tick for one symbol, staleness included. A tick replaces only its
 * own symbol's entry, so another symbol's tick does not re-render the caller.
 */
export function useLiveQuote(symbol: string | null | undefined): StockQuote | undefined {
  return useLiveStore((s) => (symbol ? s.pricesBySymbol[symbol] : undefined));
}

/** What the caller already fetched; the hook starts no request of its own. */
export interface PositionViewSources {
  /** The game's portfolio query data; undefined outside a game or while loading. */
  portfolio: PlayerPortfolio | undefined;
  /** REST quote, if the caller runs `useStockQuote` for this symbol. */
  quote?: QuotedPrice | undefined;
  /** REST details, if the caller runs `useStockDetails` for this symbol. */
  details?: QuotedPrice | undefined;
}

/**
 * {@link derivePositionView} for `symbol`, joined with its live tick. Re-renders
 * on this symbol's ticks only.
 */
export function usePositionView(
  symbol: string | null | undefined,
  { portfolio, quote, details }: PositionViewSources,
): PositionView {
  const live = useLiveQuote(symbol);
  const holding = findHolding(portfolio, symbol);
  return useMemo(
    () => derivePositionView(holding, { live, quote, details }),
    [holding, live, quote, details],
  );
}

/**
 * {@link liveTotalValue} for the portfolio, or undefined while it loads. Selects
 * a number, so only a tick that moves the total re-renders the caller.
 */
export function useLiveTotalValue(portfolio: PlayerPortfolio | undefined): number | undefined {
  return useLiveStore((s) => (portfolio ? liveTotalValue(portfolio, s.pricesBySymbol) : undefined));
}

/** {@link holdingsAtCost} at the current live ticks. Selects a number, like {@link useLiveTotalValue}. */
export function useHoldingsAtCost(portfolio: PlayerPortfolio | undefined): number {
  return useLiveStore((s) => holdingsAtCost(portfolio, s.pricesBySymbol));
}
