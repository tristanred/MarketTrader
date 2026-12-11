import { useMemo } from 'react';
import type { PlayerPortfolio } from '@markettrader/shared';
import { useLiveStore, type LiveQuote } from '@/stores/liveStore';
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
 * The live tick for one symbol, staleness and observation time included. A tick
 * replaces only its own symbol's entry, so another symbol's tick does not re-render the caller.
 */
export function useLiveQuote(symbol: string | null | undefined): LiveQuote | undefined {
  return useLiveStore((s) => (symbol ? s.pricesBySymbol[symbol] : undefined));
}

/** What the caller already fetched; the hook starts no request of its own. */
export interface PositionViewSources {
  /** The game's portfolio query data; undefined outside a game or while loading. */
  portfolio: PlayerPortfolio | undefined;
  /** The portfolio query's `dataUpdatedAt`. Without it the holding's server price only fills in for the others. */
  portfolioObservedAt?: number | undefined;
  /** REST quote, if the caller runs `useStockQuote` for this symbol. */
  quote?: QuotedPrice | undefined;
  /** The quote query's `dataUpdatedAt`. Without it the quote counts as older than any tick. */
  quoteObservedAt?: number | undefined;
  /** REST details, if the caller runs `useStockDetails` for this symbol. */
  details?: QuotedPrice | undefined;
  /** The details query's `dataUpdatedAt`. Without it details count as older than any tick. */
  detailsObservedAt?: number | undefined;
}

/**
 * {@link derivePositionView} for `symbol`, joined with its live tick, which
 * carries its own observation time. Re-renders on this symbol's ticks only.
 */
export function usePositionView(
  symbol: string | null | undefined,
  { portfolio, portfolioObservedAt, quote, quoteObservedAt, details, detailsObservedAt }: PositionViewSources,
): PositionView {
  const live = useLiveQuote(symbol);
  const holding = findHolding(portfolio, symbol);
  return useMemo(
    () =>
      derivePositionView(holding, {
        live,
        quote: quote && { ...quote, observedAt: quoteObservedAt },
        details: details && { ...details, observedAt: detailsObservedAt },
        portfolioObservedAt,
      }),
    [holding, live, quote, quoteObservedAt, details, detailsObservedAt, portfolioObservedAt],
  );
}

/**
 * {@link liveTotalValue} for the portfolio, or undefined while it loads. Selects
 * a number, so only a tick that moves the total re-renders the caller.
 */
export function useLiveTotalValue(
  portfolio: PlayerPortfolio | undefined,
  portfolioObservedAt?: number,
): number | undefined {
  return useLiveStore((s) =>
    portfolio ? liveTotalValue(portfolio, s.pricesBySymbol, portfolioObservedAt) : undefined,
  );
}

/** {@link holdingsAtCost} at the current live ticks. Selects a number, like {@link useLiveTotalValue}. */
export function useHoldingsAtCost(portfolio: PlayerPortfolio | undefined): number {
  return useLiveStore((s) => holdingsAtCost(portfolio, s.pricesBySymbol));
}
