import { Link } from 'react-router-dom';
import { cn } from '@/lib/utils';

export interface GameEndBannerProps {
  gameId: string;
  /** ISO 8601 datetime the game was scheduled to end at. */
  endDate: string;
  className?: string;
}

/**
 * Full-width strip telling members of an `ended` game why they cannot trade,
 * with the way to the final standings. The counterpart of `GameStartBanner`.
 */
export function GameEndBanner({ gameId, endDate, className }: GameEndBannerProps) {
  const scheduledEnd = new Date(endDate);
  // An admin can end a game early, and then the scheduled end is still ahead:
  // naming it would say the game ends at a time when it is already over.
  const endedOnSchedule = scheduledEnd.getTime() <= Date.now();

  return (
    <section
      aria-label="Game ended"
      className={cn(
        'flex flex-wrap items-baseline gap-x-2 gap-y-1 rounded-panel border border-hairline-strong bg-panel px-3 py-2 font-mono text-xs text-text-strong',
        className,
      )}
    >
      <span>
        Game ended
        {endedOnSchedule
          ? ` ${scheduledEnd.toLocaleString(undefined, {
              month: 'short',
              day: 'numeric',
              hour: 'numeric',
              minute: '2-digit',
            })}`
          : ''}
      </span>
      <span aria-hidden className="text-muted">·</span>
      <span className="text-muted">Trading is closed</span>
      <span aria-hidden className="text-muted">·</span>
      <Link to={`/games/${gameId}/leaderboard`} className="text-accent hover:underline">
        Final standings
      </Link>
    </section>
  );
}
