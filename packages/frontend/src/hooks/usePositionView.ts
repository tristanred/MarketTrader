import { useMemo } from 'react';
import type { PlayerPortfolio } from '@markettrader/shared';
import { useLiveStore } from '@/stores/liveStore';
import { derivePositionView, findHolding, type PositionView } from '@/lib/positionView';

/**
 * The live tick's price for one symbol. Selects a primitive, so a tick on
 * another symbol does not re-render the caller.
 */
export function useLivePrice(symbol: string | null | undefined): number | undefined {
  return useLiveStore((s) => (symbol ? s.pricesBySymbol[symbol]?.price : undefined));
}

/** What the caller already fetched; the hook starts no request of its own. */
export interface PositionViewSources {
  /** The game's portfolio query data; undefined outside a game or while loading. */
  portfolio: PlayerPortfolio | undefined;
  /** REST quote price, if the caller runs `useStockQuote` for this symbol. */
  quote?: number | undefined;
  /** REST details price, if the caller runs `useStockDetails` for this symbol. */
  details?: number | undefined;
}

/**
 * {@link derivePositionView} for `symbol`, joined with its live tick. Re-renders
 * on this symbol's ticks only.
 */
export function usePositionView(
  symbol: string | null | undefined,
  { portfolio, quote, details }: PositionViewSources,
): PositionView {
  const live = useLivePrice(symbol);
  const holding = findHolding(portfolio, symbol);
  return useMemo(
    () => derivePositionView(holding, { live, quote, details }),
    [holding, live, quote, details],
  );
}
