import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import type { MarketStatusResponse } from '@markettrader/shared';

/**
 * Polls the server's `/market/status` endpoint: which session is running and
 * whether it counts as open. The status pill labels it and the chart uses it
 * to decide which live ticks to draw; staleTime of 30s keeps the chart
 * responsive while the 60s refetch absorbs session boundaries.
 */
export function useMarketStatus() {
  return useQuery({
    queryKey: ['market', 'status'],
    queryFn: () => apiFetch<MarketStatusResponse>('/market/status'),
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}
