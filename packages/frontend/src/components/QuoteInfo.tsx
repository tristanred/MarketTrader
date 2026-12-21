import { useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useStockDetails, useStockSearch } from '@/api/stocks';
import { useMarketStatus } from '@/api/market-status';
import { usePositionView } from '@/hooks/usePositionView';
import type { Position } from '@/lib/positionView';
import { usePortfolio } from '@/api/trades';
import { AnalyzeButton } from '@/components/analysis/AnalyzeButton';
import { AnalysisPanel } from '@/components/analysis/AnalysisPanel';
import { CARD_LABEL_CLASS } from '@/components/analysis/styles';
import { useStockAnalysis } from '@/components/analysis/useStockAnalysis';
import { capture } from '@/lib/posthog';
import { ChartCanvas, RANGES } from '@/components/StockChart';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { EtfBadge } from '@/components/search/EtfBadge';
import { DelayedTag, NoQuoteTag } from '@/components/PriceStatusTags';
import { cn, formatCompactNumber, formatPct, formatUSD, tradingViewUrl } from '@/lib/utils';
import { EXTENDED_SESSION_LABELS, isTradingOpen } from '@/lib/marketSession';
import type { StockHistoryRange } from '@markettrader/shared';

export interface QuoteInfoProps {
  symbol: string;
  variant: 'compact' | 'full';
  /** When provided, the dialog renders a "Your position" card sourced from the game's portfolio. */
  gameId?: string;
  onSymbolChange?: (symbol: string) => void;
  onTradeClick?: (symbol: string) => void;
  showSearch?: boolean;
  showTradeButton?: boolean;
}

/**
 * Quote-info content shared by {@link QuoteInfoDialog} (modal) and SymbolPage
 * (standalone route). Pure presentation + data-fetching; opening/closing the
 * modal and reacting to "Trade" is left to the wrappers.
 */
export function QuoteInfo({
  symbol,
  variant,
  gameId,
  onSymbolChange,
  onTradeClick,
  showSearch = true,
  showTradeButton = true,
}: QuoteInfoProps) {
  const [range, setRange] = useState<StockHistoryRange>('1d');
  const [searchQuery, setSearchQuery] = useState('');
  const [showSuggestions, setShowSuggestions] = useState(false);
  const debouncedQuery = useDebouncedValue(searchQuery, 250);

  const details = useStockDetails(symbol);
  const search = useStockSearch(debouncedQuery);
  const marketStatus = useMarketStatus();
  const portfolio = usePortfolio(gameId ?? '');
  const analysis = useStockAnalysis(symbol);

  const requestAnalysis = () => {
    capture('stock_analysis_requested', {
      symbol,
      surface: variant === 'full' ? 'symbol_page' : 'quote_dialog',
    });
    analysis.start();
  };

  const data = details.data;
  // Outside a game there is no position, whatever the portfolio query holds.
  const gamePortfolio = gameId ? portfolio.data : undefined;
  const { price, position } = usePositionView(symbol, {
    portfolio: gamePortfolio,
    portfolioObservedAt: portfolio.dataUpdatedAt,
    details: data,
    detailsObservedAt: details.dataUpdatedAt,
  });
  const displayPrice = price?.value;
  const change = data?.change ?? 0;
  const changePercent = data?.changePercent ?? 0;
  const priceUp = change >= 0;
  // `change` is always the regular session's move, so a price printed in
  // another session gets a line of its own saying which, and how far it moved.
  const extendedSession =
    data?.priceSession && data.priceSession !== 'REGULAR' ? data.priceSession : undefined;
  const sessionChange = data?.sessionChange;

  const marketOpen = isTradingOpen(marketStatus.data);
  const lastUpdatedLabel = useMemo(() => {
    if (!data?.fetchedAt) return '—';
    return new Date(data.fetchedAt).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  }, [data?.fetchedAt]);


  const handlePick = (next: string) => {
    setSearchQuery('');
    setShowSuggestions(false);
    onSymbolChange?.(next);
  };

  return (
    <div className={cn('space-y-5', variant === 'full' && 'mx-auto max-w-3xl py-6')}>
      {showSearch && onSymbolChange && (
        <div className="relative">
          <Input
            placeholder="Enter Company or Symbol"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setShowSuggestions(true);
            }}
            onFocus={() => setShowSuggestions(true)}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="search"
          />
          {showSuggestions && search.data && search.data.length > 0 && (
            <ul className="absolute z-10 mt-1 max-h-44 w-full overflow-auto rounded-md border bg-background shadow-md">
              {search.data.slice(0, 8).map((r) => (
                <li key={r.symbol}>
                  <button
                    type="button"
                    className="flex w-full items-baseline px-3 py-2 text-left text-sm hover:bg-accent"
                    onClick={() => handlePick(r.symbol)}
                  >
                    <span className="font-medium">{r.symbol}</span>
                    <EtfBadge assetType={r.assetType} className="ml-1.5" />
                    <span className="ml-2 text-muted-foreground">{r.name}</span>
                    <span
                      className={cn(
                        'ml-auto pl-2 font-mono',
                        r.changePercent === undefined && 'text-muted-foreground',
                        r.changePercent !== undefined && r.changePercent >= 0 && 'text-gain',
                        r.changePercent !== undefined && r.changePercent < 0 && 'text-loss',
                      )}
                    >
                      {r.changePercent === undefined ? '—' : formatPct(r.changePercent)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Meta row: exchange chip + name (left) · timestamp + Analyze (right) */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-h-7 items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-accent-bg px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wider text-accent">
            <span
              className={cn(
                'h-1.5 w-1.5 rounded-full',
                marketOpen ? 'bg-gain animate-pulse-dot' : 'bg-muted',
              )}
            />
            {data?.exchange ?? '—'} · {symbol}
          </span>
          <span className="text-[10px] uppercase tracking-[0.14em] text-muted">
            {data?.companyName ?? symbol}
          </span>
        </div>
        <div className="flex flex-wrap items-start justify-end gap-x-3 gap-y-2">
          <div className="flex h-7 items-center gap-2 text-[10px] uppercase tracking-[0.14em] text-muted">
            <span>Last updated {lastUpdatedLabel}</span>
            {price?.delayed && (
              <span>
                · <DelayedTag />
              </span>
            )}
          </div>
          <AnalyzeButton
            status={analysis.status.data ?? null}
            pending={analysis.busy}
            onAnalyze={requestAnalysis}
          />
        </div>
      </div>

      {/* Hero price */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="font-mono text-[44px] font-bold leading-none tracking-tight tabular-nums">
            {displayPrice !== undefined ? formatUSD(displayPrice) : '—'}
          </div>
          {!price && position?.valuedAt === 'cost' && (
            <NoQuoteTag className="mt-2 block text-[10px] uppercase tracking-[0.14em]" />
          )}
          {data && (
            <div
              className={cn(
                'mt-2 font-mono text-sm font-semibold tabular-nums',
                priceUp ? 'text-gain' : 'text-loss',
              )}
            >
              <span aria-hidden>{priceUp ? '▲' : '▼'}</span>{' '}
              {change >= 0 ? '+' : ''}
              {change.toFixed(2)} {formatPct(changePercent)}{' '}
              <span className="font-normal text-muted">today</span>
            </div>
          )}
          {extendedSession && (
            <div
              data-testid="session-change"
              className={cn(
                'mt-1 font-mono text-xs tabular-nums',
                sessionChange === undefined
                  ? 'text-muted'
                  : sessionChange >= 0
                    ? 'text-gain'
                    : 'text-loss',
              )}
            >
              <span className="font-sans uppercase tracking-[0.14em] text-muted">
                {EXTENDED_SESSION_LABELS[extendedSession]}
                {sessionChange === undefined && ' price'}
              </span>
              {sessionChange !== undefined && (
                <>
                  {' '}
                  <span aria-hidden>{sessionChange >= 0 ? '▲' : '▼'}</span>{' '}
                  {sessionChange >= 0 ? '+' : ''}
                  {sessionChange.toFixed(2)}
                  {data?.sessionChangePercent !== undefined &&
                    ` ${formatPct(data.sessionChangePercent)}`}
                </>
              )}
            </div>
          )}
        </div>
        {data?.previousClose !== undefined && (
          <div className="rounded-md border border-hairline-strong bg-panel px-4 py-2.5">
            <div className="text-[10px] uppercase tracking-[0.14em] text-muted">Previous close</div>
            <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums">
              {formatUSD(data.previousClose)}
            </div>
          </div>
        )}
      </div>

      {/* Range selector + chart */}
      <div className="space-y-2">
        <div className="flex flex-wrap gap-1">
          {RANGES.map((r) => (
            <Button
              key={r.key}
              size="sm"
              variant={r.key === range ? 'default' : 'ghost'}
              onClick={() => setRange(r.key)}
              className="h-7 px-2 text-xs"
            >
              {r.label}
            </Button>
          ))}
        </div>
        {/* The quote view scrolls (a capped dialog, or the symbol page), so the
            wheel must reach it rather than zoom the chart. */}
        <ChartCanvas symbol={symbol} range={range} gameId={gameId} wheelZoom={false} />
      </div>

      {analysis.phase.kind !== 'idle' && (
        <AnalysisPanel
          symbol={symbol}
          phase={analysis.phase}
          alwaysStacked={variant === 'compact'}
          onDismiss={analysis.dismiss}
          onRetry={requestAnalysis}
        />
      )}

      {position && <PositionCard position={position} />}

      <VolumeBar day={data?.dayVolume} avg={data?.avgVolume} />

      {details.isError && (
        <p className="text-xs text-loss">Could not load quote details.</p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-hairline-strong pt-4">
        <a
          href={tradingViewUrl(symbol)}
          target="_blank"
          rel="noopener noreferrer"
          className="rounded-chip text-xs text-muted hover:text-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
        >
          View {symbol} on TradingView <span aria-hidden>↗</span>
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
        {showTradeButton && onTradeClick && (
          <Button
            onClick={() => onTradeClick(symbol)}
            className="px-6 uppercase tracking-wider"
          >
            Trade {symbol} →
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * The player's position, valued at the same price as the hero above it. With
 * no price at all there is no P&L to show, only "—".
 */
function PositionCard({ position }: { position: Position }) {
  return (
    <div className="rounded-md border border-hairline-strong bg-panel p-4">
      <div className={cn(CARD_LABEL_CLASS, 'mb-3')}>Your position</div>
      <div className="grid grid-cols-3 gap-4">
        <Stat
          label="Shares"
          value={String(position.owned)}
          {...(position.reserved > 0 ? { note: `${position.reserved} in orders` } : {})}
        />
        <Stat label="Avg cost" value={formatUSD(position.avgCost)} />
        {position.valuedAt === 'cost' ? (
          <Stat label="Unrealized" value="—" note="No quote" />
        ) : (
          <Stat
            label="Unrealized"
            value={<UnrealizedPnL money={position.unrealizedPnL} percent={position.unrealizedPnLPercent} />}
          />
        )}
      </div>
    </div>
  );
}

function UnrealizedPnL({ money, percent }: { money: number; percent: number }) {
  const gain = money >= 0;
  return (
    <span className={gain ? 'text-gain' : 'text-loss'}>
      {gain ? '+' : ''}
      {formatUSD(money)}{' '}
      <span className="text-muted">
        ({gain ? '+' : ''}
        {percent.toFixed(2)}%)
      </span>
    </span>
  );
}

function Stat({ label, value, note }: { label: string; value: React.ReactNode; note?: string }) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-[0.14em] text-muted">{label}</div>
      <div className="mt-1 font-mono text-base font-semibold tabular-nums">{value}</div>
      {note ? <div className="mt-0.5 font-mono text-[10px] text-muted">{note}</div> : null}
    </div>
  );
}

function VolumeBar({ day, avg }: { day: number | undefined; avg: number | undefined }) {
  if (day === undefined) return null;
  const max = Math.max(day, avg ?? day);
  const pct = max > 0 ? (day / max) * 100 : 0;
  const ratio = avg !== undefined && avg > 0 ? Math.round((day / avg) * 100) : null;
  return (
    <div className="space-y-1.5">
      <div className="flex justify-between text-[10px] uppercase tracking-[0.14em] text-muted">
        <span>Volume {formatCompactNumber(day)}</span>
        {avg !== undefined && <span>65d avg {formatCompactNumber(avg)}</span>}
      </div>
      <div className="h-1.5 rounded bg-hairline-strong">
        <div className="h-full rounded bg-accent" style={{ width: `${pct}%` }} />
      </div>
      {ratio !== null && (
        <p className="text-[10px] uppercase tracking-[0.14em] text-accent">
          {ratio}% vs avg
        </p>
      )}
    </div>
  );
}
