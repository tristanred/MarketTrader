import { useQueryClient } from '@tanstack/react-query';
import type { IndexQuote, LiveWsMessage } from '@markettrader/shared';
import { TICKER_TAPE_QUERY_KEY } from '@/api/systemSettings';
import { useLiveSocket } from './useLiveSocket';

/** Stable React Query key for the live indices cache. */
export const INDICES_QUERY_KEY = ['indices'] as const;

/** Cache key flagging that the provider couldn't fetch index quotes this tick. */
export const INDICES_UNAVAILABLE_QUERY_KEY = ['indices-unavailable'] as const;

/**
 * Subscribes to `/ws/live` for app-wide chrome data (indices + ticker-tape
 * config changes). Writes `IndexQuote[]` into the React Query cache keyed
 * `['indices']` and invalidates the ticker-tape query when its config changes.
 *
 * Mounted once at AppShell level. The connection itself — reconnects, status on
 * the `global` channel, credential refresh — is {@link useLiveSocket}'s.
 */
export function useIndicesSocket(): void {
  const queryClient = useQueryClient();

  useLiveSocket('global', '/api/ws/live', {
    onMessage: (data) => {
      let msg: LiveWsMessage;
      try {
        msg = JSON.parse(data) as LiveWsMessage;
      } catch {
        return;
      }
      if (msg.event === 'indices') {
        queryClient.setQueryData<IndexQuote[]>(INDICES_QUERY_KEY, msg.data.quotes);
        queryClient.setQueryData<boolean>(
          INDICES_UNAVAILABLE_QUERY_KEY,
          msg.data.unavailable ?? false,
        );
      } else if (msg.event === 'ticker_tape_config_changed') {
        void queryClient.invalidateQueries({ queryKey: TICKER_TAPE_QUERY_KEY });
      }
    },
  });
}
