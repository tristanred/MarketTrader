import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, API_BASE, ApiError } from '@/lib/api';
import { useAuthStore } from '@/stores/authStore';
import { applyGameEvent, type GameEvent } from '@/api/game-events';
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

type OwnOutcome = Extract<GameEvent['event'], 'trade_executed' | 'order_placed' | 'order_cancelled'>;

/**
 * Feeds a mutation's own outcome through {@link applyGameEvent} as the socket
 * event it amounts to, so a confirmed change refreshes the same caches whether
 * or not the socket is up to echo it.
 */
function useApplyOwnOutcome(): (gameId: string, outcome: OwnOutcome) => void {
  const qc = useQueryClient();
  return (gameId, outcome) => {
    const viewerUserId = useAuthStore.getState().user?.id;
    // The session ended while the request was in flight; nothing is "ours" to refresh.
    if (!viewerUserId) return;
    applyGameEvent(qc, { gameId, viewerUserId }, { event: outcome, data: { playerId: viewerUserId } });
  };
}

export function usePortfolio(gameId: string) {
  return useQuery({
    queryKey: tradeKeys.portfolio(gameId),
    queryFn: () => apiFetch<PlayerPortfolio>(`/games/${gameId}/portfolio`),
    enabled: !!gameId,
    // Game events refresh this (applyGameEvent in api/game-events.ts). The
    // 5-min interval is a stale-tab safety net, not the primary refresh path.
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
 * 201 → executed, 202 → pending. The hook layer mirrors {@link apiFetch}'s
 * auth/refresh behavior because we need raw status code access here.
 */
async function placeTradeRaw(gameId: string, body: PlaceTradeRequest): Promise<PlaceTradeResponse> {
  const token = useAuthStore.getState().token;
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const res = await fetch(`${API_BASE}/games/${gameId}/trades`, {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify(body),
  });
  if (res.status === 201) {
    const data = (await res.json()) as Omit<PlaceTradeExecuted, 'kind'>;
    return { kind: 'executed', ...data };
  }
  if (res.status === 202) {
    const data = (await res.json()) as
      | { pending: PendingTrade }
      | { orders: WorkingOrder[] };
    if ('orders' in data) return { kind: 'working', orders: data.orders };
    return { kind: 'pending', pending: data.pending };
  }
  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    // empty body
  }
  throw new ApiError(res.status, parsed, `${res.status} ${res.statusText}`);
}

/** Places an order; a fill counts as `trade_executed`, a resting or queued order as `order_placed`. */
export function usePlaceTrade(gameId: string) {
  const applyOwnOutcome = useApplyOwnOutcome();
  return useMutation({
    mutationFn: (body: PlaceTradeRequest) => placeTradeRaw(gameId, body),
    // A pending mutation takes each new render's options, onSuccess included,
    // so the game is pinned when the request starts (see sentFor).
    onMutate: () => gameId,
    onSuccess: (res, _body, sentFor) =>
      applyOwnOutcome(sentFor, res.kind === 'executed' ? 'trade_executed' : 'order_placed'),
  });
}

export function useWorkingOrders(gameId: string) {
  return useQuery({
    queryKey: tradeKeys.working(gameId),
    queryFn: () => apiFetch<WorkingOrder[]>(`/games/${gameId}/trades?status=working`),
    enabled: !!gameId,
    // Game events refresh this (applyGameEvent in api/game-events.ts).
    // Polling here is a stale-tab safety net.
    refetchInterval: 300_000,
  });
}

/** Cancels a resting order; on success it counts as the viewer's own `order_cancelled`. */
export function useCancelWorkingOrder(gameId: string) {
  const applyOwnOutcome = useApplyOwnOutcome();
  return useMutation({
    mutationFn: (tradeId: string) =>
      apiFetch<void>(`/games/${gameId}/trades/${tradeId}`, { method: 'DELETE' }),
    onMutate: () => gameId,
    onSuccess: (_res, _tradeId, sentFor) => applyOwnOutcome(sentFor, 'order_cancelled'),
  });
}

export function usePendingTrades(gameId: string) {
  return useQuery({
    queryKey: tradeKeys.pending(gameId),
    queryFn: () => apiFetch<PendingTrade[]>(`/games/${gameId}/trades/pending`),
    enabled: !!gameId,
    // Game events refresh this (applyGameEvent in api/game-events.ts).
    // Polling here is a stale-tab safety net.
    refetchInterval: 300_000,
  });
}

/** Cancels an order queued for the open; on success it counts as the viewer's own `order_cancelled`. */
export function useCancelPendingTrade(gameId: string) {
  const applyOwnOutcome = useApplyOwnOutcome();
  return useMutation({
    mutationFn: (pendingId: string) =>
      apiFetch<void>(`/games/${gameId}/trades/pending/${pendingId}`, { method: 'DELETE' }),
    onMutate: () => gameId,
    onSuccess: (_res, _pendingId, sentFor) => applyOwnOutcome(sentFor, 'order_cancelled'),
  });
}
