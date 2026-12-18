import type { PlayerPortfolio } from '@markettrader/shared';
import { useLiveStore } from '@/stores/liveStore';
import { revalueAtLivePrices } from '@/lib/positionMath';
import { PortfolioPanel } from './PortfolioPanel';

export interface LivePortfolioPanelProps {
  /** The player's portfolio as last read; `undefined` while it loads. */
  portfolio: PlayerPortfolio | undefined;
  startingBalance: number;
  className?: string;
}

/**
 * {@link PortfolioPanel} kept in step with live prices, so the total moves
 * with the holdings listed under it. It subscribes here, to a single number,
 * so that a tick re-renders this panel and not the arena around it.
 */
export function LivePortfolioPanel({ portfolio, startingBalance, className }: LivePortfolioPanelProps) {
  const value = useLiveStore((s) =>
    portfolio
      ? revalueAtLivePrices(portfolio.totalValue, portfolio.holdings, s.pricesBySymbol)
      : startingBalance,
  );
  const pnlPct = startingBalance > 0 ? ((value - startingBalance) / startingBalance) * 100 : 0;

  return (
    <PortfolioPanel
      value={value}
      pnlPct={pnlPct}
      cash={portfolio?.cashBalance ?? 0}
      // Day P&L is not available from the server yet.
      dayPnl={0}
      {...(className ? { className } : {})}
    />
  );
}
