import { useEffect, useRef, type MutableRefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/authStore';
import { useLiveStore } from '@/stores/liveStore';
import { useConnectionStore } from '@/stores/connectionStore';
import { ReconnectController, attachResumeListeners } from '@/lib/reconnect';
import { gameKeys } from '@/api/games';
import { tradeKeys } from '@/api/trades';
import { leaderboardHistoryKeys } from '@/api/leaderboard-history';
import { toast } from '@/components/ui/toast';
import { useAchievementUnlockStream } from './useAchievementUnlockStream';
import { isStaleCredentialClose, wsAuthProtocols } from '@/lib/wsAuth';
import { tryRefresh } from '@/lib/api';
import type { GameWithLeaderboard, WsClientEvent, WsServerEvent } from '@markettrader/shared';

/**
 * WebSocket URL for a game. Carries no credential: the access token is offered
 * in the `Sec-WebSocket-Protocol` header — see {@link wsAuthProtocols}.
 */
function buildWsUrl(gameId: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${window.location.host}/api/games/${gameId}/live`;
}

/**
 * Quiet period before a changed symbol set is pushed. The server caps
 * `subscribe` frames per minute, and a user flicking between watchlists would
 * otherwise send one per click.
 */
const SUBSCRIBE_DEBOUNCE_MS = 250;

/**
 * Wait before re-sending a `subscribe` the server refused for `wsSubscribes`.
 * The server keeps the previous set and still counts the refused frame, so a
 * quick retry would only be refused again; one full window (the limit is per
 * minute) lets it drain. Re-armed on every refusal.
 */
const SUBSCRIBE_RETRY_MS = 60_000;

type TimerRef = MutableRefObject<ReturnType<typeof setTimeout> | null>;

function clearTimer(ref: TimerRef): void {
  if (ref.current === null) return;
  clearTimeout(ref.current);
  ref.current = null;
}

/**
 * Opens a per-game WebSocket connection, dispatches inbound events into the
 * live store, sends a `subscribe` message once a changed symbol list settles,
 * and reconnects under {@link ReconnectController}'s backoff policy. Publishes
 * its health on the `game` channel of {@link useConnectionStore}. Returns
 * nothing; tear-down happens on unmount.
 *
 * @param myGamePlayerId - The viewer's gamePlayerId, used to filter
 *   achievement_unlocked events to only those belonging to the current player.
 *   Pass null when the viewer is not yet a member of the game.
 */
export function useGameSocket(gameId: string, symbols: string[], myGamePlayerId: string | null): void {
  const token = useAuthStore((s) => s.token);
  const qc = useQueryClient();
  // Stash qc + store setters in refs so the primary effect can depend only on
  // [gameId, token]. The setters happen to be stable today (Zustand v5), but
  // a stable dep list keeps the WS from ever tearing down on incidental
  // provider remounts.
  const qcRef = useRef(qc);
  qcRef.current = qc;

  const { handle: handleAchievementUnlock } = useAchievementUnlockStream(gameId, myGamePlayerId);
  const handleAchievementUnlockRef = useRef(handleAchievementUnlock);
  handleAchievementUnlockRef.current = handleAchievementUnlock;
  const myUserId = useAuthStore((s) => s.user?.id ?? null);
  const myUserIdRef = useRef(myUserId);
  myUserIdRef.current = myUserId;

  const wsRef = useRef<WebSocket | null>(null);
  const symbolsRef = useRef<string[]>(symbols);
  symbolsRef.current = symbols;
  // Tracks the last sorted-joined symbol set actually sent on this socket.
  // Reset on socket open so the first subscribe after a reconnect always fires.
  const lastSentKeyRef = useRef<string | null>(null);
  // Pending re-send after a refused subscribe. While set, symbol changes wait
  // for it instead of spending more of the refused window.
  const subscribeRetryRef: TimerRef = useRef(null);

  useEffect(() => {
    if (!gameId || !token) return;
    let cancelled = false;
    useLiveStore.getState().reset();
    const { setStatus } = useConnectionStore.getState();
    const reconnect = new ReconnectController();

    const sendSubscribe = (ws: WebSocket, syms: string[]) => {
      if (syms.length === 0) return;
      const key = [...syms].sort().join(',');
      if (lastSentKeyRef.current === key) return;
      const msg: WsClientEvent = { event: 'subscribe', data: { symbols: syms } };
      try {
        ws.send(JSON.stringify(msg));
        lastSentKeyRef.current = key;
      } catch {
        // socket may have just closed
      }
    };

    const connect = () => {
      if (cancelled) return;
      setStatus('game', 'connecting');
      const ws = new WebSocket(buildWsUrl(gameId), wsAuthProtocols(token));
      wsRef.current = ws;
      let openedAt = 0;

      ws.onopen = () => {
        openedAt = Date.now();
        reconnect.markOpen();
        setStatus('game', 'live');
        lastSentKeyRef.current = null;
        clearTimer(subscribeRetryRef);
        sendSubscribe(ws, symbolsRef.current);
      };

      ws.onmessage = (evt) => {
        try {
          const parsed = JSON.parse(evt.data) as WsServerEvent;
          const store = useLiveStore.getState();
          if (parsed.event === 'price_update') store.applyPriceUpdate(parsed.data);
          else if (parsed.event === 'leaderboard_update') {
            // Every page shows the leaderboard that came with `useGame`, so the
            // push replaces that copy. A game that has not loaded yet is left
            // alone: its first read will carry standings at least this fresh.
            qcRef.current.setQueryData<GameWithLeaderboard>(gameKeys.detail(gameId), (game) =>
              game ? { ...game, leaderboard: parsed.data } : game,
            );
            // History snapshot was written server-side just before this
            // broadcast — refresh sparklines and the race chart so they
            // pick up the new point on the next render.
            void qcRef.current.invalidateQueries({ queryKey: leaderboardHistoryKeys.all });
          }
          else if (parsed.event === 'trade_executed') {
            store.applyTradeExecuted(parsed.data);
            // A working order may have just flipped to executed — refresh.
            void qcRef.current.invalidateQueries({ queryKey: tradeKeys.working(gameId) });
            void qcRef.current.invalidateQueries({ queryKey: tradeKeys.pending(gameId) });
            // `playerId` here is a user id. Our own fill — including a resting
            // order the settler just filled — needs a chart marker and a fresh
            // avg-cost line.
            if (parsed.data.playerId === myUserIdRef.current) {
              void qcRef.current.invalidateQueries({ queryKey: tradeKeys.history(gameId), exact: true });
              void qcRef.current.invalidateQueries({ queryKey: tradeKeys.portfolio(gameId) });
            }
          } else if (parsed.event === 'order_placed') {
            void qcRef.current.invalidateQueries({ queryKey: tradeKeys.working(gameId) });
            // Our own new order holds cash or shares, so buying power and the
            // "N in orders" marks change — also in the tabs that did not place it.
            if (parsed.data.playerId === myUserIdRef.current) {
              void qcRef.current.invalidateQueries({ queryKey: tradeKeys.portfolio(gameId) });
            }
          } else if (parsed.event === 'order_cancelled') {
            void qcRef.current.invalidateQueries({ queryKey: tradeKeys.working(gameId) });
            void qcRef.current.invalidateQueries({ queryKey: tradeKeys.pending(gameId) });
            void qcRef.current.invalidateQueries({ queryKey: tradeKeys.portfolio(gameId) });
          } else if (parsed.event === 'order_triggered') {
            void qcRef.current.invalidateQueries({ queryKey: tradeKeys.working(gameId) });
            toast({
              title: 'Stop triggered',
              description: `Order ${parsed.data.tradeId.slice(0, 8)} now resting as a limit at ${parsed.data.triggerPrice.toFixed(2)}.`,
              variant: 'success',
            });
          } else if (parsed.event === 'achievement_unlocked') {
            handleAchievementUnlockRef.current(parsed.data);
            void qcRef.current.invalidateQueries({ queryKey: ['achievements', gameId] });
          } else if (parsed.event === 'error' && parsed.data.limit === 'wsSubscribes') {
            // The server still holds the previous set, so what we last sent is
            // not what it has; forget it so the retry is not skipped as a repeat.
            lastSentKeyRef.current = null;
            clearTimer(subscribeRetryRef);
            subscribeRetryRef.current = setTimeout(() => {
              subscribeRetryRef.current = null;
              if (wsRef.current !== ws || ws.readyState !== WebSocket.OPEN) return;
              sendSubscribe(ws, symbolsRef.current);
            }, SUBSCRIBE_RETRY_MS);
          }
        } catch {
          // malformed — drop
        }
      };

      ws.onerror = () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
      };

      ws.onclose = (evt?: CloseEvent) => {
        clearTimer(subscribeRetryRef);
        if (cancelled) return;
        // The server closes established sockets with the policy code once the
        // access token expires. Reconnecting re-offers the same dead token, so
        // refresh instead and let the new token re-run this effect. One that
        // lands immediately is an authorization refusal, which a fresh token
        // would not fix — back off normally so it can reach `offline`. A frame
        // this socket sent and the server refused carries its own code and
        // takes the backoff path too.
        if (isStaleCredentialClose(evt?.code, openedAt)) {
          setStatus('game', 'reconnecting');
          void tryRefresh();
          return;
        }
        setStatus('game', reconnect.scheduleReconnect(connect) === null ? 'offline' : 'reconnecting');
      };
    };

    // Only revives a socket that has spent its attempt budget — a healthy or
    // already-pending one is left alone.
    const resume = () => {
      if (cancelled || !reconnect.exhausted) return;
      reconnect.reset();
      connect();
    };
    const detachResume = attachResumeListeners(resume);
    const unsubscribeRetry = useConnectionStore.subscribe((s, prev) => {
      if (s.retryNonce !== prev.retryNonce) resume();
    });

    connect();

    return () => {
      cancelled = true;
      clearTimer(subscribeRetryRef);
      detachResume();
      unsubscribeRetry();
      reconnect.cancel();
      if (wsRef.current) {
        try {
          wsRef.current.close();
        } catch {
          // ignore
        }
        wsRef.current = null;
      }
      lastSentKeyRef.current = null;
      setStatus('game', 'idle');
    };
  }, [gameId, token]);

  // When the parent's symbol list changes, push a fresh subscribe once the set
  // has been stable for SUBSCRIBE_DEBOUNCE_MS — but only when the sorted set
  // actually differs from what was last sent. Keyed on the sorted set rather
  // than the array, so a parent that rebuilds an equal array every render
  // cannot keep resetting the timer.
  const symbolsKey = [...symbols].sort().join(',');
  useEffect(() => {
    if (symbolsKey === '') return;
    const handle = setTimeout(() => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      // A refused subscribe is waiting to retry, and it sends the latest set.
      if (subscribeRetryRef.current !== null) return;
      if (lastSentKeyRef.current === symbolsKey) return;
      const msg: WsClientEvent = { event: 'subscribe', data: { symbols: symbolsRef.current } };
      try {
        ws.send(JSON.stringify(msg));
        lastSentKeyRef.current = symbolsKey;
      } catch {
        // ignore
      }
    }, SUBSCRIBE_DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [symbolsKey]);
}
