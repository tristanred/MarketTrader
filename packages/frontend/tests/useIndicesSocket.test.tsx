import { act, renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  useIndicesSocket,
  INDICES_QUERY_KEY,
  INDICES_UNAVAILABLE_QUERY_KEY,
} from '@/hooks/useIndicesSocket';
import { TICKER_TAPE_QUERY_KEY } from '@/api/systemSettings';
import { useAuthStore } from '@/stores/authStore';
import { useConnectionStore } from '@/stores/connectionStore';
import { WS_AUTH_SUBPROTOCOL, WS_CREDENTIAL_STALE_AFTER_MS, WS_POLICY_CLOSE_CODE } from '@/lib/wsAuth';
import { tryRefresh } from '@/lib/api';
import { captureException } from '@/lib/posthog';
import type { IndexQuote, WsIndicesEvent, WsTickerTapeConfigChangedEvent } from '@markettrader/shared';
import type React from 'react';
import { FakeWebSocket } from './fakeWebSocket';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return { ...actual, tryRefresh: vi.fn(async () => true) };
});

vi.mock('@/lib/posthog', () => ({ captureException: vi.fn() }));

function wrapper(qc: QueryClient) {
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
}

// Connection lifecycle — backoff, close codes, resume, teardown — is
// openLiveSocket's and tested in tests/lib/liveSocket.test.ts. This suite
// covers what the hook adds: its path, its channel, and its messages.
describe('useIndicesSocket', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.install();
    vi.mocked(tryRefresh).mockClear();
    vi.mocked(captureException).mockClear();
    useAuthStore.setState({ token: 'tok', user: { id: 'u', username: 'u', groups: [] } });
    useConnectionStore.setState({ game: 'idle', global: 'idle', retryNonce: 0 });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function tick(ms = 0) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  /** Mounts the hook and lets the socket open. */
  async function mountOpen(qc = new QueryClient()) {
    const view = renderHook(() => useIndicesSocket(), { wrapper: wrapper(qc) });
    await tick(1);
    return { qc, view, socket: FakeWebSocket.latest() };
  }

  it('writes quotes into INDICES_QUERY_KEY and unavailable=false on a healthy indices message', async () => {
    const { qc, socket } = await mountOpen();
    const event: WsIndicesEvent = {
      event: 'indices',
      data: {
        quotes: [{ symbol: '^GSPC', last: 5000, changeAbs: 1, changePct: 0.02 }],
        at: '2026-05-15T14:00:00Z',
      },
    };
    socket.receive(event);
    expect(qc.getQueryData<IndexQuote[]>(INDICES_QUERY_KEY)).toEqual(event.data.quotes);
    expect(qc.getQueryData<boolean>(INDICES_UNAVAILABLE_QUERY_KEY)).toBe(false);
  });

  it('writes unavailable=true when the indices message carries the flag', async () => {
    const { qc, socket } = await mountOpen();
    const event: WsIndicesEvent = {
      event: 'indices',
      data: { quotes: [], at: '2026-05-15T14:00:00Z', unavailable: true },
    };
    socket.receive(event);
    expect(qc.getQueryData<boolean>(INDICES_UNAVAILABLE_QUERY_KEY)).toBe(true);
  });

  it('invalidates the ticker-tape query on a config-changed message', async () => {
    const qc = new QueryClient();
    qc.setQueryData(TICKER_TAPE_QUERY_KEY, { symbols: ['OLD'], updatedAt: 'old' });
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const { socket } = await mountOpen(qc);
    const event: WsTickerTapeConfigChangedEvent = {
      event: 'ticker_tape_config_changed',
      data: { symbols: ['NEW'], at: '2026-05-15T14:00:00Z' },
    };
    socket.receive(event);
    expect(spy).toHaveBeenCalledWith({ queryKey: TICKER_TAPE_QUERY_KEY });
  });

  it('swallows malformed messages without throwing or reporting them', async () => {
    const { qc, socket } = await mountOpen();
    expect(() => socket.receiveRaw('not-json')).not.toThrow();
    expect(qc.getQueryData<IndexQuote[]>(INDICES_QUERY_KEY)).toBeUndefined();
    expect(captureException).not.toHaveBeenCalled();
  });

  it('reports a handler that throws once, and handles the next frame on the same socket', async () => {
    const qc = new QueryClient();
    const { socket } = await mountOpen(qc);
    vi.spyOn(qc, 'setQueryData').mockImplementationOnce(() => {
      throw new Error('boom');
    });
    const indices = (last: number): WsIndicesEvent => ({
      event: 'indices',
      data: { quotes: [{ symbol: '^GSPC', last, changeAbs: 1, changePct: 0.02 }], at: '2026-05-15T14:00:00Z' },
    });

    expect(() => socket.receive(indices(1))).not.toThrow();
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }), {
      boundary: 'live_socket',
      channel: 'global',
      callback: 'onMessage',
    });

    socket.receive(indices(2));
    expect(qc.getQueryData<IndexQuote[]>(INDICES_QUERY_KEY)?.[0]?.last).toBe(2);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(useConnectionStore.getState().global).toBe('live');
  });

  it('offers the token as a subprotocol on /ws/live and keeps it out of the URL', async () => {
    const { socket } = await mountOpen();
    expect(socket.url).toContain('/api/ws/live');
    // The URL is written verbatim to proxy and process logs, so the credential
    // must never appear in it — see the server's F6/F22 regression test.
    expect(socket.url).not.toContain('tok');
    expect(socket.protocols).toEqual([WS_AUTH_SUBPROTOCOL, 'tok']);
  });

  it('does not open a socket when there is no auth token', () => {
    useAuthStore.setState({ token: null, user: null });
    renderHook(() => useIndicesSocket(), { wrapper: wrapper(new QueryClient()) });
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it('tracks connection status on the global channel through open, close and unmount', async () => {
    const view = renderHook(() => useIndicesSocket(), { wrapper: wrapper(new QueryClient()) });
    expect(useConnectionStore.getState().global).toBe('connecting');
    await tick(1);
    expect(useConnectionStore.getState().global).toBe('live');

    await act(async () => FakeWebSocket.latest().closeWith(1006));
    expect(useConnectionStore.getState().global).toBe('reconnecting');

    view.unmount();
    expect(useConnectionStore.getState().global).toBe('idle');
    expect(useConnectionStore.getState().game).toBe('idle');
  });

  it('reconnects at once on the token a credential close refreshed', async () => {
    vi.mocked(tryRefresh).mockImplementationOnce(async () => {
      useAuthStore.setState({ token: 'tok-new' });
      return true;
    });
    await mountOpen();
    await tick(WS_CREDENTIAL_STALE_AFTER_MS);
    await act(async () => FakeWebSocket.latest().closeWith(WS_POLICY_CLOSE_CODE));
    await tick(1);

    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.latest().protocols).toEqual([WS_AUTH_SUBPROTOCOL, 'tok-new']);
    expect(useConnectionStore.getState().global).toBe('live');
  });

  it('keeps the last indices through a token rotation and its new socket', async () => {
    const { qc, socket } = await mountOpen();
    const event: WsIndicesEvent = {
      event: 'indices',
      data: { quotes: [{ symbol: '^GSPC', last: 5000, changeAbs: 1, changePct: 0.02 }], at: '2026-05-15T14:00:00Z' },
    };
    socket.receive(event);

    act(() => useAuthStore.setState({ token: 'tok-rotated' }));
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(useConnectionStore.getState().global).toBe('connecting');
    expect(qc.getQueryData<IndexQuote[]>(INDICES_QUERY_KEY)).toEqual(event.data.quotes);
  });
});
