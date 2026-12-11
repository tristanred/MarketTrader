import { useEffect, useRef, type MutableRefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/authStore';
import { useLiveStore } from '@/stores/liveStore';
import { tradeKeys } from '@/api/trades';
import { leaderboardHistoryKeys } from '@/api/leaderboard-history';
import { toast } from '@/components/ui/toast';
import { useAchievementUnlockStream } from './useAchievementUnlockStream';
import { useLiveSocket } from './useLiveSocket';
import type { WsClientEvent, WsServerEvent } from '@markettrader/shared';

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

/** Order-insensitive identity of a symbol set, for skipping repeat subscribes. */
function subscribeKey(symbols: string[]): string {
  return [...symbols].sort().join(',');
}

/**
 * Keeps the per-game live socket open, dispatches inbound events into the live
 * store, and sends a `subscribe` message once a changed symbol list settles.
 * The connection itself — reconnects, status on the `game` channel, credential
 * refresh — is {@link useLiveSocket}'s. The live store is cleared when `gameId`
 * changes or on unmount, never on a reconnect or a new token.
 *
 * @param myGamePlayerId - The viewer's gamePlayerId, used to filter
 *   achievement_unlocked events to only those belonging to the current player.
 *   Pass null when the viewer is not yet a member of the game.
 */
export function useGameSocket(gameId: string, symbols: string[], myGamePlayerId: string | null): void {
  const token = useAuthStore((s) => s.token);
  const qc = useQueryClient();
  const qcRef = useRef(qc);
  qcRef.current = qc;

  const { handle: handleAchievementUnlock } = useAchievementUnlockStream(gameId, myGamePlayerId);
  const handleAchievementUnlockRef = useRef(handleAchievementUnlock);
  handleAchievementUnlockRef.current = handleAchievementUnlock;
  const myUserId = useAuthStore((s) => s.user?.id ?? null);
  const myUserIdRef = useRef(myUserId);
  myUserIdRef.current = myUserId;

  const symbolsRef = useRef<string[]>(symbols);
  symbolsRef.current = symbols;
  // Tracks the last sorted-joined symbol set actually sent on this socket.
  // Reset on socket open so the first subscribe after a reconnect always fires.
  const lastSentKeyRef = useRef<string | null>(null);
  // Pending re-send after a refused subscribe. While set, symbol changes wait
  // for it instead of spending more of the refused window. Cleared on every
  // open and close, so when it fires the socket it was armed on is still open.
  const subscribeRetryRef: TimerRef = useRef(null);

  // Live data belongs to the game, not to one socket: a new token (every 15
  // minutes) or a dropped connection replaces the socket but keeps the last
  // numbers on screen, and the connection pill says they are not live. Only a
  // different game, or leaving the page, clears them.
  useEffect(() => () => useLiveStore.getState().reset(), [gameId]);

  // Per-socket state goes with the socket useLiveSocket replaces on the same
  // [game, token]; dispose does not call onClose, so it is dropped here.
  useEffect(() => {
    if (!gameId || !token) return;
    return () => {
      clearTimer(subscribeRetryRef);
      lastSentKeyRef.current = null;
    };
  }, [gameId, token]);

  const sendSubscribe = (syms: string[]) => {
    const socket = socketRef.current;
    if (!socket?.isOpen || syms.length === 0) return;
    const key = subscribeKey(syms);
    if (lastSentKeyRef.current === key) return;
    const msg: WsClientEvent = { event: 'subscribe', data: { symbols: syms } };
    if (socket.send(JSON.stringify(msg))) lastSentKeyRef.current = key;
  };

  const handleMessage = (data: string) => {
    // Only the parse is caught here: a handler's own throw is left to
    // openLiveSocket, which reports it once and keeps the socket open.
    let parsed: WsServerEvent;
    try {
      parsed = JSON.parse(data) as WsServerEvent;
    } catch {
      return;
    }
    const store = useLiveStore.getState();
    if (parsed.event === 'price_update') store.applyPriceUpdate(parsed.data);
    else if (parsed.event === 'leaderboard_update') {
      store.applyLeaderboard(parsed.data);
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
        sendSubscribe(symbolsRef.current);
      }, SUBSCRIBE_RETRY_MS);
    }
  };

  const socketRef = useLiveSocket('game', gameId ? `/api/games/${gameId}/live` : null, {
    onMessage: handleMessage,
    onOpen: () => {
      lastSentKeyRef.current = null;
      clearTimer(subscribeRetryRef);
      sendSubscribe(symbolsRef.current);
    },
    onClose: () => clearTimer(subscribeRetryRef),
  });

  // When the parent's symbol list changes, push a fresh subscribe once the set
  // has been stable for SUBSCRIBE_DEBOUNCE_MS — but only when the sorted set
  // actually differs from what was last sent. Keyed on the sorted set rather
  // than the array, so a parent that rebuilds an equal array every render
  // cannot keep resetting the timer.
  const symbolsKey = subscribeKey(symbols);
  useEffect(() => {
    if (symbolsKey === '') return;
    const handle = setTimeout(() => {
      // A refused subscribe is waiting to retry, and it sends the latest set.
      if (subscribeRetryRef.current !== null) return;
      sendSubscribe(symbolsRef.current);
    }, SUBSCRIBE_DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [symbolsKey]);
}
