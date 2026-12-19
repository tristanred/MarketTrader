import type { QueryClient, QueryKey } from '@tanstack/react-query';
import type { GameWithLeaderboard, LeaderboardEntry } from '@markettrader/shared';
import { gameKeys } from '@/api/games';
import { tradeKeys } from '@/api/trades';
import { leaderboardHistoryKeys } from '@/api/leaderboard-history';
import { achievementKeys } from '@/api/achievements';

/**
 * Something that happened in a game, as far as the query cache is concerned.
 * The game socket's frames satisfy it as they arrive; the trade mutations build
 * the same shapes from their responses. `playerId` is always a *user* id.
 * `order_placed` covers any order the server is now holding — resting, or
 * queued for the open — and `order_cancelled` either kind leaving.
 */
export type GameEvent =
  | { event: 'leaderboard_update'; data: LeaderboardEntry[] }
  | { event: 'trade_executed'; data: { playerId: string } }
  | { event: 'order_placed'; data: { playerId: string } }
  | { event: 'order_cancelled'; data: { playerId: string } }
  | { event: 'order_triggered'; data: { playerId: string } }
  | { event: 'portfolio_changed'; data: { playerId: string } }
  | { event: 'achievement_unlocked' };

/** The game being viewed and who is viewing it; `viewerUserId` is null before sign-in. */
export interface GameEventScope {
  gameId: string;
  viewerUserId: string | null;
}

type OrderEvent = Extract<GameEvent, { event: 'order_placed' | 'order_cancelled' | 'order_triggered' }>;

function isOrderEvent(e: GameEvent): e is OrderEvent {
  return e.event === 'order_placed' || e.event === 'order_cancelled' || e.event === 'order_triggered';
}

/**
 * True for an event about someone else's resting or queued order. Those are
 * private: the server sends them only to the owner, and the client ignores any
 * that reach it anyway — no cache effect, no toast. Before sign-in no order is
 * the viewer's.
 */
export function isAnotherPlayersOrder(scope: GameEventScope, e: GameEvent): boolean {
  return isOrderEvent(e) && (scope.viewerUserId === null || e.data.playerId !== scope.viewerUserId);
}

/**
 * Brings the query cache up to date with one game event, touching only what it
 * can have changed: another player's fill moves the standings alone, the
 * viewer's own events move their own data and the leaderboard. Idempotent, so
 * a mutation's outcome echoed by the socket costs a refetch, never a wrong value.
 */
export function applyGameEvent(qc: QueryClient, scope: GameEventScope, e: GameEvent): void {
  const { gameId } = scope;
  // Each trade key names one query, but `history` is a prefix of `pending`
  // and `working`; matching exactly keeps a stale history from refetching both.
  const stale = (queryKey: QueryKey) => void qc.invalidateQueries({ queryKey, exact: true });
  const staleFamily = (queryKey: QueryKey) => void qc.invalidateQueries({ queryKey });
  const own = (playerId: string) => scope.viewerUserId !== null && playerId === scope.viewerUserId;
  if (isAnotherPlayersOrder(scope, e)) return;

  switch (e.event) {
    case 'leaderboard_update':
      qc.setQueryData<GameWithLeaderboard>(gameKeys.detail(gameId), (game) =>
        game ? { ...game, leaderboard: e.data } : game,
      );
      // A game GET already in flight may have been answered before these
      // standings and would land over them; restart it so the last write wins.
      if (qc.isFetching({ queryKey: gameKeys.detail(gameId), exact: true }) > 0) {
        stale(gameKeys.detail(gameId));
      }
      // The server writes a history snapshot just before this broadcast.
      staleFamily(leaderboardHistoryKeys.inGame(gameId));
      return;
    case 'trade_executed':
      // Another player's fill moves only the standings, which arrive in the
      // leaderboard_update the server broadcasts after it. It cannot change
      // anything of the viewer's.
      if (!own(e.data.playerId)) return;
      // A resting or queued order may be the one that filled.
      stale(tradeKeys.working(gameId));
      stale(tradeKeys.pending(gameId));
      stale(tradeKeys.history(gameId));
      stale(tradeKeys.portfolio(gameId));
      // A broadcast leaderboard may never come: the route throttles it.
      stale(gameKeys.detail(gameId));
      return;
    case 'order_placed':
      stale(tradeKeys.working(gameId));
      stale(tradeKeys.pending(gameId));
      // The order holds cash or shares: buying power and the "N in orders"
      // marks move. The standings should not — their cash counts what open
      // orders hold — so the detail refetch only guards a server that differs.
      stale(tradeKeys.portfolio(gameId));
      stale(gameKeys.detail(gameId));
      return;
    case 'order_cancelled':
      stale(tradeKeys.working(gameId));
      stale(tradeKeys.pending(gameId));
      stale(tradeKeys.portfolio(gameId));
      stale(gameKeys.detail(gameId));
      return;
    case 'order_triggered':
      stale(tradeKeys.working(gameId));
      return;
    case 'portfolio_changed':
      // An admin edit, a reset or a removal: any of the viewer's own data may
      // have moved, trades included, and the payload says nothing of which.
      if (!own(e.data.playerId)) return;
      stale(tradeKeys.working(gameId));
      stale(tradeKeys.pending(gameId));
      stale(tradeKeys.history(gameId));
      stale(tradeKeys.portfolio(gameId));
      stale(gameKeys.detail(gameId));
      return;
    case 'achievement_unlocked':
      staleFamily(achievementKeys.inGame(gameId));
      return;
    default: {
      const unhandled: never = e;
      throw new Error(`unhandled game event ${JSON.stringify(unhandled)}`);
    }
  }
}
