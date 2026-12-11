import { useEffect, useRef, type RefObject } from 'react';
import { useAuthStore } from '@/stores/authStore';
import type { ConnectionChannel } from '@/stores/connectionStore';
import { openLiveSocket, type LiveSocket, type LiveSocketOptions } from '@/lib/liveSocket';

/** The callbacks a hook gives {@link useLiveSocket}; see {@link LiveSocketOptions}. */
export type LiveSocketHandlers = Pick<LiveSocketOptions, 'onMessage' | 'onOpen' | 'onClose'>;

/**
 * Keeps one {@link openLiveSocket} open on `path` while a user is signed in,
 * and replaces it when the access token or the path changes — which is how a
 * token refreshed after a credential close gets its new socket. A null `path`
 * opens nothing. Handlers are read when they fire, so they may close over the
 * latest render. Returns the current live socket, or null while there is none.
 */
export function useLiveSocket(
  channel: ConnectionChannel,
  path: string | null,
  handlers: LiveSocketHandlers,
): RefObject<LiveSocket | null> {
  const token = useAuthStore((s) => s.token);
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const socketRef = useRef<LiveSocket | null>(null);

  useEffect(() => {
    if (!path || !token) return;
    const socket = openLiveSocket({
      path,
      token,
      channel,
      onMessage: (data) => handlersRef.current.onMessage(data),
      onOpen: () => handlersRef.current.onOpen?.(),
      onClose: () => handlersRef.current.onClose?.(),
    });
    socketRef.current = socket;
    return () => {
      socket.dispose();
      socketRef.current = null;
    };
  }, [channel, path, token]);

  return socketRef;
}
