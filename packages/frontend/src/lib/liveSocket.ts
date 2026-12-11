import { useConnectionStore, type ConnectionChannel } from '@/stores/connectionStore';
import { ReconnectController, attachResumeListeners } from '@/lib/reconnect';
import { classifyClose, wsAuthProtocols, type CloseKind } from '@/lib/wsAuth';
import { tryRefresh } from '@/lib/api';
import { captureException } from '@/lib/posthog';

/** What {@link openLiveSocket} needs to run one authenticated live socket. */
export interface LiveSocketOptions {
  /** Server path, e.g. `/api/ws/live`; the scheme and host come from the page. */
  path: string;
  /** Access token offered in the subprotocol. A new token needs a new live socket. */
  token: string;
  /** Channel of {@link useConnectionStore} this socket publishes its status on. */
  channel: ConnectionChannel;
  /**
   * Receives every text frame. Binary frames are dropped: the server sends none.
   * Like the other callbacks, a throw is reported to PostHog once and goes no
   * further: the socket stays open and the next frame is handled.
   */
  onMessage: (data: string) => void;
  /** Runs on every open, after the status is `live` — the place to (re)send subscriptions. */
  onOpen?: () => void;
  /** Runs on every close that {@link LiveSocket.dispose} did not cause, before the reconnect decision. */
  onClose?: () => void;
}

type LiveSocketCallback = 'onMessage' | 'onOpen' | 'onClose';

/** A live socket that reconnects by itself until it is disposed. */
export interface LiveSocket {
  /** True while the current underlying socket is open. */
  readonly isOpen: boolean;
  /** Sends a text frame on the current socket. Returns false, sending nothing, when none is open. */
  send(data: string): boolean;
  /** Closes the socket, drops every timer and listener, and publishes `idle`. Idempotent. */
  dispose(): void;
}

/**
 * Whether a close calls for a token refresh or a backoff reconnect. The
 * `Record` makes a new {@link CloseKind} fail typecheck until it is decided here.
 */
const CLOSE_REACTION: Record<CloseKind, 'refresh' | 'backoff'> = {
  'credential-stale': 'refresh',
  refused: 'backoff',
  'invalid-frame': 'backoff',
  'limit-exceeded': 'backoff',
  dropped: 'backoff',
};

function liveSocketUrl(path: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${window.location.host}${path}`;
}

/**
 * Opens an authenticated live socket and keeps it alive: reconnects under
 * {@link ReconnectController}'s backoff, publishes its health on `channel`, and
 * resumes a given-up socket on a user retry, on `online`, or when the tab
 * becomes visible.
 *
 * A 1008 on an established socket means the access token expired: the socket
 * refreshes it with {@link tryRefresh} and stops. It does not reconnect on the
 * old token; the caller disposes it and opens a new one on the new token.
 * A route callback that throws is reported with {@link captureException} and
 * changes nothing about the connection.
 */
export function openLiveSocket(options: LiveSocketOptions): LiveSocket {
  const { path, token, channel, onMessage, onOpen, onClose } = options;
  const { setStatus } = useConnectionStore.getState();
  const reconnect = new ReconnectController();
  let current: WebSocket | null = null;
  let disposed = false;

  // A route callback's throw must not reach the socket's own handlers: thrown
  // from onclose it would skip the reconnect decision and leave the status
  // `live` on a dead socket. Caught here rather than rethrown, which would make
  // PostHog's unhandled-error capture report it a second time.
  const guard = (callback: LiveSocketCallback, run: () => void) => {
    try {
      run();
    } catch (error) {
      captureException(error, { boundary: 'live_socket', channel, callback });
    }
  };

  const connect = () => {
    if (disposed) return;
    setStatus(channel, 'connecting');
    const ws = new WebSocket(liveSocketUrl(path), wsAuthProtocols(token));
    current = ws;
    let openedAt = 0;

    ws.onopen = () => {
      openedAt = Date.now();
      reconnect.markOpen();
      setStatus(channel, 'live');
      guard('onOpen', () => onOpen?.());
    };

    ws.onmessage = (evt: MessageEvent) => {
      const { data } = evt;
      if (typeof data === 'string') guard('onMessage', () => onMessage(data));
    };

    // A fault usually fires error *and* close; funnelling both through close
    // keeps one drop from spending two attempts of the budget.
    ws.onerror = () => ws.close();

    ws.onclose = (evt: CloseEvent) => {
      if (disposed) return;
      guard('onClose', () => onClose?.());
      if (CLOSE_REACTION[classifyClose(evt.code, openedAt)] === 'refresh') {
        setStatus(channel, 'reconnecting');
        void tryRefresh();
        return;
      }
      setStatus(channel, reconnect.scheduleReconnect(connect) === null ? 'offline' : 'reconnecting');
    };
  };

  // Only revives a socket that has spent its attempt budget — a healthy or
  // already-pending one is left alone.
  const resume = () => {
    if (disposed || !reconnect.exhausted) return;
    reconnect.reset();
    connect();
  };
  const detachResume = attachResumeListeners(resume);
  const unsubscribeRetry = useConnectionStore.subscribe((s, prev) => {
    if (s.retryNonce !== prev.retryNonce) resume();
  });

  connect();

  return {
    get isOpen() {
      return current !== null && current.readyState === WebSocket.OPEN;
    },
    send(data) {
      if (current === null || current.readyState !== WebSocket.OPEN) return false;
      current.send(data);
      return true;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      detachResume();
      unsubscribeRetry();
      reconnect.cancel();
      current?.close();
      current = null;
      setStatus(channel, 'idle');
    },
  };
}
