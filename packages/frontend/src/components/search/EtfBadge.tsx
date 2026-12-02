import type { AssetType } from '@markettrader/shared';
import { cn } from '@/lib/utils';

/**
 * Marks an ETF row in symbol search, so funds (including leveraged ones like
 * TQQQ) are not mistaken for stocks. Renders nothing for stocks or unknown types.
 */
export function EtfBadge({
  assetType,
  className,
}: {
  assetType?: AssetType | undefined;
  className?: string;
}) {
  if (assetType !== 'etf') return null;
  return (
    <span
      title="Exchange-traded fund"
      className={cn(
        'shrink-0 self-center rounded-full bg-accent-bg px-1.5 py-px text-[10px] font-semibold uppercase leading-none tracking-wider text-accent',
        className,
      )}
    >
      ETF
    </span>
  );
}
