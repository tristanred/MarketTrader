import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { Info } from 'lucide-react';
import { useLiveClock } from '@/hooks/useLiveClock';
import { INDICES_QUERY_KEY, INDICES_UNAVAILABLE_QUERY_KEY } from '@/hooks/useIndicesSocket';
import { AboutGameModal } from './AboutGameModal';
import { useMarketStatus } from '@/api/market-status';
import { useSetSelectedSymbol } from '@/contexts/SelectedSymbolContext';
import { selectConnectionStatus, useConnectionStore } from '@/stores/connectionStore';
import type { GameStatus, IndexQuote } from '@markettrader/shared';
import { cn } from '@/lib/utils';
import { isTradingOpen, marketSessionLabel } from '@/lib/marketSession';

export interface StatusStripGameContext {
  gameId: string;
  name: string;
  /** Selects the marker: `pending` shows NOT STARTED and `ended` ENDED, rather than a day count. */
  status: GameStatus;
  dayCurrent: number;
  dayTotal: number;
}

export interface StatusStripProps {
  /** When provided, the right cluster shows the game marker + name + info button. */
  gameContext?: StatusStripGameContext;
}

/**
 * Second row of global chrome. Left: the running market session (its dot
 * pulses while that session is open for trading), ticking ET clock,
 * a {@link ConnectionPill} reflecting live-socket health, three major index
 * quotes. Right (only inside a game): the DAY n/N marker, or NOT STARTED
 * before the start and ENDED after the end, and an info button that opens
 * {@link AboutGameModal}.
 */
export function StatusStrip({ gameContext }: StatusStripProps) {
  const clock = useLiveClock();
  const marketStatus = useMarketStatus();
  // Cache is fed by useIndicesSocket — queryFn is a no-op since we never fetch.
  const indices = useQuery<IndexQuote[]>({
    queryKey: INDICES_QUERY_KEY,
    queryFn: () => [],
    enabled: false,
    initialData: [],
  });
  const unavailable = useQuery<boolean>({
    queryKey: INDICES_UNAVAILABLE_QUERY_KEY,
    queryFn: () => false,
    enabled: false,
    initialData: false,
  });

  const isOpen = isTradingOpen(marketStatus.data);
  const [aboutOpen, setAboutOpen] = useState(false);
  const params = useParams();
  const inGame = !!params.gameId;
  const setSelectedSymbol = useSetSelectedSymbol();

  return (
    <div className="flex items-center justify-between gap-3 overflow-hidden border-b border-hairline-strong bg-bg/95 px-4 py-1 text-[11px] font-mono text-muted tracking-[0.04em]">
      <div className="flex min-w-0 flex-1 items-center gap-4 overflow-hidden">
        <span className="flex shrink-0 items-center gap-1.5">
          <span
            className={cn(
              'inline-block h-1.5 w-1.5 rounded-full',
              isOpen
                ? 'bg-accent shadow-[0_0_6px_var(--accent)] animate-pulse-dot'
                : 'bg-muted',
            )}
            aria-hidden
          />
          {marketSessionLabel(marketStatus.data?.state)}
        </span>
        <span className="shrink-0">{clock} ET</span>
        <ConnectionPill />
        <span className="hidden min-w-0 items-center gap-4 overflow-hidden lg:flex">
          {unavailable.data ? (
            <span className="text-loss">INDICES UNAVAILABLE</span>
          ) : (
            indices.data?.map((q) => {
              const content = (
                <>
                  <span className="text-text">{q.symbol}</span>
                  <span>{formatLast(q.last)}</span>
                  <span className={q.changePct >= 0 ? 'text-gain' : 'text-loss'}>
                    {formatPct(q.changePct)}
                  </span>
                </>
              );
              const className = 'flex items-baseline gap-1 whitespace-nowrap hover:text-accent';
              return inGame ? (
                <button
                  key={q.symbol}
                  type="button"
                  onClick={() => setSelectedSymbol(q.symbol)}
                  className={className}
                >
                  {content}
                </button>
              ) : (
                <Link key={q.symbol} to={`/symbols/${q.symbol}`} className={className}>
                  {content}
                </Link>
              );
            })
          )}
        </span>
      </div>
      {gameContext ? (
        <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
          <span>
            {gameContext.status === 'pending'
              ? 'NOT STARTED'
              : gameContext.status === 'ended'
                ? 'ENDED'
                : `DAY ${gameContext.dayCurrent} / ${gameContext.dayTotal}`}{' '}
            · {gameContext.name}
          </span>
          <button
            type="button"
            onClick={() => setAboutOpen(true)}
            className="text-muted hover:text-text"
            aria-label="Game info"
          >
            <Info className="h-3 w-3" />
          </button>
          <AboutGameModal
            gameId={gameContext.gameId}
            open={aboutOpen}
            onOpenChange={setAboutOpen}
          />
        </div>
      ) : null}
    </div>
  );
}

/**
 * The LIVE indicator, doubling as the recovery affordance: sockets stop
 * retrying once their attempt budget is spent, so `offline` has to give the
 * user a way back rather than just a label.
 */
function ConnectionPill() {
  const status = useConnectionStore(selectConnectionStatus);
  const requestRetry = useConnectionStore((s) => s.requestRetry);

  if (status === 'offline') {
    return (
      <button
        type="button"
        onClick={requestRetry}
        className="shrink-0 rounded-chip bg-loss/15 px-2 py-0.5 text-[10px] tracking-[0.14em] text-loss hover:bg-loss/25"
      >
        OFFLINE · RECONNECT
      </button>
    );
  }
  if (status === 'reconnecting') {
    return (
      <span className="shrink-0 animate-pulse rounded-chip bg-hairline px-2 py-0.5 text-[10px] tracking-[0.14em] text-muted">
        RECONNECTING
      </span>
    );
  }
  return (
    <span className="shrink-0 rounded-chip bg-accent-bg px-2 py-0.5 text-[10px] tracking-[0.14em] text-accent">
      LIVE
    </span>
  );
}

function formatLast(n: number): string {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(n);
}
function formatPct(n: number): string {
  // Normalize near-zero so a tiny negative doesn't render "−0.00%".
  const v = Math.abs(n) < 0.005 ? 0 : n;
  const sign = v > 0 ? '+' : v < 0 ? '−' : '';
  return `${sign}${Math.abs(v).toFixed(2)}%`;
}
