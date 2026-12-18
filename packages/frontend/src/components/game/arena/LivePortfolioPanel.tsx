import type { PlayerPortfolio } from '@markettrader/shared';
import { useHoldingsAtCost, useLiveTotalValue } from '@/hooks/usePositionView';
import { PortfolioPanel } from './PortfolioPanel';

export interface LivePortfolioPanelProps {
  /** The player's portfolio as last read; `undefined` while it loads. */
  portfolio: PlayerPortfolio | undefined;
  /** The portfolio query's `dataUpdatedAt`. Without it every live tick outranks the server's prices. */
  portfolioObservedAt?: number;
  startingBalance: number;
  className?: string;
}

/**
 * {@link PortfolioPanel} kept in step with live prices, so the total moves
 * with the holdings listed under it. It subscribes here, to two numbers, so
 * that a tick re-renders this panel and not the arena around it.
 */
export function LivePortfolioPanel({
  portfolio,
  portfolioObservedAt,
  startingBalance,
  className,
}: LivePortfolioPanelProps) {
  const value = useLiveTotalValue(portfolio, portfolioObservedAt) ?? startingBalance;
  const atCost = useHoldingsAtCost(portfolio);
  const pnlPct = startingBalance > 0 ? ((value - startingBalance) / startingBalance) * 100 : 0;

  return (
    <PortfolioPanel
      value={value}
      pnlPct={pnlPct}
      cash={portfolio?.cashBalance ?? 0}
      // Day P&L is not available from the server yet.
      dayPnl={0}
      carriesAtCost={atCost > 0}
      {...(className ? { className } : {})}
    />
  );
}
