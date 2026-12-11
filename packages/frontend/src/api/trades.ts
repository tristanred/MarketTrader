import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, apiFetchWithStatus, ApiError } from '@/lib/api';
import { gameKeys } from '@/api/games';
import type {
  PendingTrade,
  PlaceTradeRequest,
  PlayerPortfolio,
  Trade,
  WorkingOrder,
} from '@markettrader/shared';

export const tradeKeys = {
  portfolio: (gameId: string) => ['portfolio', gameId] as const,
  history: (gameId: string) => ['trades', gameId] as const,
  pending: (gameId: string) => ['trades', gameId, 'pending'] as const,
  working: (gameId: string) => ['trades', gameId, 'working'] as const,
};

export function usePortfolio(gameId: string) {
  return useQuery({
    queryKey: tradeKeys.portfolio(gameId),
    queryFn: () => apiFetch<PlayerPortfolio>(`/games/${gameId}/portfolio`),
    enabled: !!gameId,
    // Live updates arrive via the per-game WebSocket invalidating this query
    // on trade_executed / order_cancelled. The 5-min interval is a stale-tab
    // safety net, not the primary refresh path.
    refetchInterval: 300_000,
  });
}

export function useTradeHistory(gameId: string) {
  return useQuery({
    queryKey: tradeKeys.history(gameId),
    queryFn: () => apiFetch<Trade[]>(`/games/${gameId}/trades`),
    enabled: !!gameId,
  });
}

/** Successful immediate fill from `POST /games/:id/trades`. */
export interface PlaceTradeExecuted {
  kind: 'executed';
  trade: Trade;
  cashBalance: number;
  /** True when the server filled at a cached price because the live provider was rate-limited. */
  priceWasStale?: boolean;
  /** Age of the cached price in milliseconds. Only present when `priceWasStale` is true. */
  priceAgeMs?: number;
}

/** Queued-pending response from `POST /games/:id/trades` (HTTP 202, market-hours queue). */
export interface PlaceTradePending {
  kind: 'pending';
  pending: PendingTrade;
}

/**
 * Resting limit/stop/bracket order response from `POST /games/:id/trades`
 * (HTTP 202). For a bracket this contains three rows (entry + take_profit +
 * stop_loss); for other types, one row.
 */
export interface PlaceTradeWorking {
  kind: 'working';
  orders: WorkingOrder[];
}

export type PlaceTradeResponse =
  | PlaceTradeExecuted
  | PlaceTradePending
  | PlaceTradeWorking;

/**
 * Calls `POST /games/:id/trades` and discriminates the response by status code:
 * 201 → executed, 202 → working (`orders`) or pending (`pending`). Goes through
 * {@link apiFetchWithStatus}, so an expired token is refreshed and the order
 * resent once — safe because the route's 401 comes from `authenticate`, before
 * the handler runs. A refusal throws {@link ApiError} with the server's body.
 */
async function placeTradeRaw(gameId: string, body: PlaceTradeRequest): Promise<PlaceTradeResponse> {
  const res = await apiFetchWithStatus<
    Omit<PlaceTradeExecuted, 'kind'> | { pending: PendingTrade } | { orders: WorkingOrder[] }
  >(`/games/${gameId}/trades`, { method: 'POST', body });
  if (res.status === 201 && 'trade' in res.data) return { kind: 'executed', ...res.data };
  if (res.status === 202 && 'orders' in res.data) return { kind: 'working', orders: res.data.orders };
  if (res.status === 202 && 'pending' in res.data) return { kind: 'pending', pending: res.data.pending };
  throw new ApiError(res.status, res.data, `${res.status} unexpected trade response`);
}

export function usePlaceTrade(gameId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: PlaceTradeRequest) => placeTradeRaw(gameId, body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: tradeKeys.portfolio(gameId) });
      void qc.invalidateQueries({ queryKey: tradeKeys.history(gameId) });
      void qc.invalidateQueries({ queryKey: tradeKeys.pending(gameId) });
      void qc.invalidateQueries({ queryKey: tradeKeys.working(gameId) });
      void qc.invalidateQueries({ queryKey: gameKeys.detail(gameId) });
    },
  });
}

export function useWorkingOrders(gameId: string) {
  return useQuery({
    queryKey: tradeKeys.working(gameId),
    queryFn: () => apiFetch<WorkingOrder[]>(`/games/${gameId}/trades?status=working`),
    enabled: !!gameId,
    // WS invalidates this on order_placed / order_cancelled / order_triggered /
    // trade_executed. Polling here is a stale-tab safety net.
    refetchInterval: 300_000,
  });
}

export function useCancelWorkingOrder(gameId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (tradeId: string) =>
      apiFetch<void>(`/games/${gameId}/trades/${tradeId}`, { method: 'DELETE' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: tradeKeys.working(gameId) });
      void qc.invalidateQueries({ queryKey: tradeKeys.pending(gameId) });
      void qc.invalidateQueries({ queryKey: tradeKeys.portfolio(gameId) });
      void qc.invalidateQueries({ queryKey: gameKeys.detail(gameId) });
    },
  });
}

export function usePendingTrades(gameId: string) {
  return useQuery({
    queryKey: tradeKeys.pending(gameId),
    queryFn: () => apiFetch<PendingTrade[]>(`/games/${gameId}/trades/pending`),
    enabled: !!gameId,
    // WS invalidates this on trade_executed / order_cancelled. Polling here
    // is a stale-tab safety net.
    refetchInterval: 300_000,
  });
}

export function useCancelPendingTrade(gameId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (pendingId: string) =>
      apiFetch<void>(`/games/${gameId}/trades/pending/${pendingId}`, { method: 'DELETE' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: tradeKeys.pending(gameId) });
      void qc.invalidateQueries({ queryKey: tradeKeys.portfolio(gameId) });
      void qc.invalidateQueries({ queryKey: gameKeys.detail(gameId) });
    },
  });
}
