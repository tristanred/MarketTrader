import { cn } from '@/lib/utils';

/** Marks a price from a recent cached quote; the same "Delayed" look as {@link QuoteInfo}'s timestamp line. */
export function DelayedTag({ className }: { className?: string }) {
  return (
    <span className={cn('text-loss', className)} title="Last known price; live market data is rate-limited">
      Delayed
    </span>
  );
}

/** Stands where a price would be when there is none: the "—" is the price, this is why. */
export function NoQuoteTag({ className }: { className?: string }) {
  return (
    <span className={cn('text-muted', className)} title="No current quote for this symbol">
      No quote
    </span>
  );
}

/** Marks a value carried at average cost because the symbol has no quote. */
export function AtCostTag({ className }: { className?: string }) {
  return (
    <span className={cn('text-muted', className)} title="No current quote; valued at average cost">
      at cost
    </span>
  );
}

/** Shown under a portfolio total that carries at least one holding at cost. */
export const AT_COST_TOTAL_NOTE = 'Some positions have no current quote and are valued at cost.';
