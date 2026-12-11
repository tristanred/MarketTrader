import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openLiveSocket, type LiveSocket, type LiveSocketOptions } from '@/lib/liveSocket';
import { useConnectionStore } from '@/stores/connectionStore';
import {
  WS_AUTH_SUBPROTOCOL,
  WS_CREDENTIAL_STALE_AFTER_MS,
  WS_INVALID_FRAME_CLOSE_CODE,
  WS_LIMIT_EXCEEDED_CLOSE_CODE,
  WS_POLICY_CLOSE_CODE,
} from '@/lib/wsAuth';
import { RECONNECT_MAX_ATTEMPTS, RECONNECT_STABLE_MS } from '@/lib/reconnect';
import { tryRefresh } from '@/lib/api';
import { captureException } from '@/lib/posthog';
import { FakeWebSocket } from '../fakeWebSocket';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return { ...actual, tryRefresh: vi.fn(async () => true) };
});

vi.mock('@/lib/posthog', () => ({ captureException: vi.fn() }));

describe('openLiveSocket', () => {
  let socket: LiveSocket | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.install();
    vi.mocked(tryRefresh).mockClear();
    vi.mocked(captureException).mockClear();
    useConnectionStore.setState({ game: 'idle', global: 'idle', retryNonce: 0 });
    // Jitter pinned to its upper bound so delays are exactly the curve.
    vi.spyOn(Math, 'random').mockReturnValue(1);
  });
  afterEach(() => {
    socket?.dispose();
    socket = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function open(overrides: Partial<LiveSocketOptions> = {}): LiveSocket {
    socket = openLiveSocket({
      path: '/api/ws/live',
      token: 'jwt-abc',
      channel: 'global',
      onMessage: () => {},
      ...overrides,
    });
    return socket;
  }

  const status = () => useConnectionStore.getState().global;
  const count = () => FakeWebSocket.instances.length;

  /** Lets the fake's handshake complete. Fake timers give a 0 ms timer set during a tick 1 ms. */
  const handshake = () => vi.advanceTimersByTimeAsync(1);

  /** Backoff delay before the given attempt, with jitter pinned to the ceiling. */
  const delayFor = (attempt: number) => Math.min(1_000 * 2 ** (attempt - 1), 30_000);

  /** Drops the newest socket the moment it is open and lets the backoff elapse. */
  async function dropAndWait(attempt: number, code = 1006) {
    FakeWebSocket.latest().closeWith(code);
    await vi.advanceTimersByTimeAsync(delayFor(attempt));
    await handshake();
  }

  describe('connecting', () => {
    it('offers the token as a subprotocol and keeps it out of the URL', () => {
      open();
      const ws = FakeWebSocket.latest();
      expect(ws.url).toBe(`ws://${window.location.host}/api/ws/live`);
      // Proxy and process logs record the request line verbatim.
      expect(ws.url).not.toContain('jwt-abc');
      expect(ws.protocols).toEqual([WS_AUTH_SUBPROTOCOL, 'jwt-abc']);
    });

    it('publishes connecting, then live, on its own channel only', async () => {
      open({ channel: 'game' });
      expect(useConnectionStore.getState().game).toBe('connecting');
      await handshake();
      expect(useConnectionStore.getState().game).toBe('live');
      expect(useConnectionStore.getState().global).toBe('idle');
    });

    it('calls onOpen after publishing live, on every open', async () => {
      const seen: string[] = [];
      open({ onOpen: () => seen.push(status()) });
      await handshake();
      await dropAndWait(1);
      expect(seen).toEqual(['live', 'live']);
    });
  });

  describe('messages and sends', () => {
    it('hands each text frame to onMessage', async () => {
      const onMessage = vi.fn();
      open({ onMessage });
      await handshake();
      FakeWebSocket.latest().receive({ event: 'indices' });
      expect(onMessage).toHaveBeenCalledWith('{"event":"indices"}');
    });

    it('drops a binary frame — the server only sends text', async () => {
      const onMessage = vi.fn();
      open({ onMessage });
      await handshake();
      FakeWebSocket.latest().receiveRaw(new Blob(['x']));
      expect(onMessage).not.toHaveBeenCalled();
    });

    it('sends only while a socket is open, and says whether it did', async () => {
      const live = open();
      expect(live.isOpen).toBe(false);
      expect(live.send('early')).toBe(false);

      await handshake();
      expect(live.isOpen).toBe(true);
      expect(live.send('frame')).toBe(true);
      expect(FakeWebSocket.latest().sent).toEqual(['frame']);

      FakeWebSocket.latest().closeWith(1006);
      expect(live.isOpen).toBe(false);
      expect(live.send('late')).toBe(false);
    });
  });

  describe('a throwing callback', () => {
    const boom = () => {
      throw new Error('boom');
    };

    it('is reported once, keeps the socket open, and the next frame is still handled', async () => {
      const seen: string[] = [];
      open({
        onMessage: (data) => {
          seen.push(data);
          if (seen.length === 1) boom();
        },
      });
      await handshake();
      const ws = FakeWebSocket.latest();

      expect(() => ws.receive({ n: 1 })).not.toThrow();
      ws.receive({ n: 2 });

      expect(seen).toEqual(['{"n":1}', '{"n":2}']);
      expect(captureException).toHaveBeenCalledTimes(1);
      expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }), {
        boundary: 'live_socket',
        channel: 'global',
        callback: 'onMessage',
      });
      expect(ws.readyState).toBe(FakeWebSocket.OPEN);
      expect(status()).toBe('live');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(count()).toBe(1);
    });

    it('in onClose still lets the close schedule its reconnect', async () => {
      open({ onClose: boom });
      await handshake();
      expect(() => FakeWebSocket.latest().closeWith(1006)).not.toThrow();

      expect(captureException).toHaveBeenCalledTimes(1);
      expect(status()).toBe('reconnecting');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(count()).toBe(2);
    });

    it('in onClose still lets a credential close refresh the token', async () => {
      open({ onClose: boom });
      await handshake();
      await vi.advanceTimersByTimeAsync(WS_CREDENTIAL_STALE_AFTER_MS);
      FakeWebSocket.latest().closeWith(WS_POLICY_CLOSE_CODE);

      expect(tryRefresh).toHaveBeenCalledTimes(1);
      expect(status()).toBe('reconnecting');
    });

    it('in onOpen leaves the socket live and its frames handled', async () => {
      const onMessage = vi.fn();
      open({ onOpen: boom, onMessage });
      await handshake();

      expect(captureException).toHaveBeenCalledTimes(1);
      expect(status()).toBe('live');
      FakeWebSocket.latest().receive({ n: 1 });
      expect(onMessage).toHaveBeenCalledTimes(1);
    });
  });

  describe('closes', () => {
    it('calls onClose on a close it did not cause', async () => {
      const onClose = vi.fn();
      open({ onClose });
      await handshake();
      FakeWebSocket.latest().closeWith(1006);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('spends one attempt on a fault that fires error and close', async () => {
      open();
      await handshake();
      FakeWebSocket.latest().fail();
      await vi.advanceTimersByTimeAsync(999);
      expect(count()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(count()).toBe(2);
      // Had the error spent an attempt of its own, this drop would wait 4s.
      await handshake();
      FakeWebSocket.latest().fail();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(count()).toBe(3);
    });

    it('refreshes the token on a 1008 to an established socket, and does not reconnect itself', async () => {
      open();
      await handshake();
      await vi.advanceTimersByTimeAsync(WS_CREDENTIAL_STALE_AFTER_MS);
      FakeWebSocket.latest().closeWith(WS_POLICY_CLOSE_CODE);

      expect(tryRefresh).toHaveBeenCalledTimes(1);
      expect(status()).toBe('reconnecting');
      // The refreshed token reaches the caller, which opens a new socket on it.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(count()).toBe(1);
    });

    it('backs off on a 1008 right after open and reaches offline without a refresh', async () => {
      open();
      await handshake();
      for (let attempt = 1; attempt <= RECONNECT_MAX_ATTEMPTS; attempt++) {
        await dropAndWait(attempt, WS_POLICY_CLOSE_CODE);
      }
      FakeWebSocket.latest().closeWith(WS_POLICY_CLOSE_CODE);

      expect(tryRefresh).not.toHaveBeenCalled();
      expect(count()).toBe(1 + RECONNECT_MAX_ATTEMPTS);
      expect(status()).toBe('offline');
    });

    it.each([
      ['a refused frame', WS_INVALID_FRAME_CLOSE_CODE],
      ['the connection cap', WS_LIMIT_EXCEEDED_CLOSE_CODE],
      ['a dropped connection', 1006],
    ])('backs off without a refresh on %s, however long the socket was open', async (_, code) => {
      open();
      await handshake();
      await vi.advanceTimersByTimeAsync(10_000);
      FakeWebSocket.latest().closeWith(code);

      expect(tryRefresh).not.toHaveBeenCalled();
      expect(status()).toBe('reconnecting');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(count()).toBe(2);
    });
  });

  describe('backoff', () => {
    it('grows the delay across open-then-close cycles', async () => {
      open();
      await handshake();
      for (const delay of [1_000, 2_000, 4_000]) {
        const before = count();
        FakeWebSocket.latest().closeWith(1006);
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(count()).toBe(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(count()).toBe(before + 1);
        await handshake();
      }
    });

    it('restarts at the base delay only once a socket has stayed open for the stability window', async () => {
      open();
      await handshake();
      await dropAndWait(1);

      // Closed 2 ms short of the window: still a failure, so the delay doubles.
      await vi.advanceTimersByTimeAsync(RECONNECT_STABLE_MS - 2);
      FakeWebSocket.latest().closeWith(1006);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(count()).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(count()).toBe(3);

      // Through the window: the counter clears.
      await handshake();
      await vi.advanceTimersByTimeAsync(RECONNECT_STABLE_MS);
      FakeWebSocket.latest().closeWith(1006);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(count()).toBe(4);
    });

    it('gives up after the attempt budget and reports offline', async () => {
      open();
      await handshake();
      for (let attempt = 1; attempt <= RECONNECT_MAX_ATTEMPTS; attempt++) await dropAndWait(attempt);
      FakeWebSocket.latest().closeWith(1006);
      await vi.advanceTimersByTimeAsync(120_000);

      expect(count()).toBe(1 + RECONNECT_MAX_ATTEMPTS);
      expect(status()).toBe('offline');
    });
  });

  describe('resuming', () => {
    async function exhaust() {
      open();
      await handshake();
      for (let attempt = 1; attempt <= RECONNECT_MAX_ATTEMPTS; attempt++) await dropAndWait(attempt);
      FakeWebSocket.latest().closeWith(1006);
      expect(status()).toBe('offline');
    }

    it('reconnects a given-up socket when the user asks to retry', async () => {
      await exhaust();
      useConnectionStore.getState().requestRetry();
      await handshake();
      expect(count()).toBe(2 + RECONNECT_MAX_ATTEMPTS);
      expect(status()).toBe('live');
    });

    it('reconnects a given-up socket when the browser comes back online', async () => {
      await exhaust();
      window.dispatchEvent(new Event('online'));
      await handshake();
      expect(status()).toBe('live');
    });

    it('leaves a healthy or pending socket alone on a retry', async () => {
      open();
      await handshake();
      useConnectionStore.getState().requestRetry();
      expect(count()).toBe(1);

      FakeWebSocket.latest().closeWith(1006);
      useConnectionStore.getState().requestRetry();
      expect(count()).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(count()).toBe(2);
    });
  });

  describe('dispose', () => {
    it('closes an in-flight socket and publishes idle', () => {
      const live = open();
      const ws = FakeWebSocket.latest();
      live.dispose();
      expect(ws.readyState).toBe(FakeWebSocket.CLOSED);
      expect(status()).toBe('idle');
    });

    it('does not call onClose, refresh, or reconnect after it', async () => {
      const onClose = vi.fn();
      const live = open({ onClose });
      await handshake();
      await vi.advanceTimersByTimeAsync(WS_CREDENTIAL_STALE_AFTER_MS);
      live.dispose();
      expect(onClose).not.toHaveBeenCalled();
      expect(tryRefresh).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(count()).toBe(1);
      expect(status()).toBe('idle');
    });

    it('cancels a pending reconnect and stops answering retries', async () => {
      const live = open();
      await handshake();
      FakeWebSocket.latest().closeWith(1006);
      live.dispose();
      await vi.advanceTimersByTimeAsync(60_000);
      useConnectionStore.getState().requestRetry();
      window.dispatchEvent(new Event('online'));
      expect(count()).toBe(1);
      expect(status()).toBe('idle');
    });
  });
});
