import { Panel, PanelHeader, PanelBody } from '@/components/panel';
import { cn } from '@/lib/utils';
import { AT_COST_TOTAL_NOTE } from '@/components/PriceStatusTags';

export interface PortfolioPanelProps {
  value: number;
  pnlPct: number;
  cash: number;
  dayPnl: number;
  /** Some holding in `value` has no quote and is carried at cost; says so under the grid. */
  carriesAtCost?: boolean;
  className?: string;
}

/**
 * Left-column compact 2×2 stat grid: portfolio value / P&L / available cash / day P&L.
 * "Available": the standings' Cash column also counts what open buy orders hold.
 */
export function PortfolioPanel({ value, pnlPct, cash, dayPnl, carriesAtCost = false, className }: PortfolioPanelProps) {
  return (
    <Panel className={className}>
      <PanelHeader>Your portfolio</PanelHeader>
      <PanelBody>
        <div className="grid grid-cols-2 gap-x-3 gap-y-2">
          <Stat label="Value" value={formatUsd(value)} />
          <Stat label="P&L" value={formatPct(pnlPct)} tone={pnlPct >= 0 ? 'gain' : 'loss'} />
          <Stat label="Available cash" value={formatUsd(cash)} dim />
          <Stat label="Day" value={formatDayPnl(dayPnl)} tone={dayPnl >= 0 ? 'gain' : 'loss'} />
        </div>
        {carriesAtCost ? <p className="mt-2 text-[10px] text-muted">{AT_COST_TOTAL_NOTE}</p> : null}
      </PanelBody>
    </Panel>
  );
}

function Stat({
  label,
  value,
  tone,
  dim,
}: {
  label: string;
  value: string;
  tone?: 'gain' | 'loss';
  dim?: boolean;
}) {
  return (
    <div>
      <div className="text-[9px] uppercase tracking-[0.16em] text-muted">{label}</div>
      <div
        className={cn(
          'font-mono text-sm font-semibold',
          tone === 'gain' && 'text-gain',
          tone === 'loss' && 'text-loss',
          dim && 'text-muted',
        )}
      >
        {value}
      </div>
    </div>
  );
}

function formatUsd(n: number): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);
}
function formatPct(n: number): string {
  // Normalize near-zero so a tiny negative doesn't render "−0.00%".
  const v = Math.abs(n) < 0.005 ? 0 : n;
  const sign = v > 0 ? '+' : v < 0 ? '−' : '';
  return `${sign}${Math.abs(v).toFixed(2)}%`;
}
function formatDayPnl(n: number): string {
  // Normalize near-zero so a tiny negative doesn't render "−$0.00".
  const v = Math.abs(n) < 0.005 ? 0 : n;
  const sign = v > 0 ? '+' : v < 0 ? '−' : '';
  return `${sign}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
