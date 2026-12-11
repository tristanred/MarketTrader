import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { useGameSocket } from '../src/hooks/useGameSocket';
import { useAuthStore } from '../src/stores/authStore';
import { useLiveStore } from '../src/stores/liveStore';
import { useConnectionStore } from '../src/stores/connectionStore';
import { WS_AUTH_SUBPROTOCOL, WS_CREDENTIAL_STALE_AFTER_MS, WS_POLICY_CLOSE_CODE } from '../src/lib/wsAuth';
import { tryRefresh } from '../src/lib/api';
import { captureException } from '../src/lib/posthog';
import { toast } from '../src/components/ui/toast';
import { gameKeys } from '../src/api/games';
import { tradeKeys } from '../src/api/trades';
import type { GameWithLeaderboard, LeaderboardEntry } from '@markettrader/shared';
import { FakeWebSocket } from './fakeWebSocket';

vi.mock('../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api')>();
  return { ...actual, tryRefresh: vi.fn(async () => true) };
});

vi.mock('../src/lib/posthog', () => ({ captureException: vi.fn() }));

vi.mock('../src/components/ui/toast', () => ({ toast: vi.fn() }));

function withQueryClient(children: React.ReactNode, qc?: QueryClient) {
  const client = qc ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function Harness({ symbols, gameId = 'game-1' }: { symbols: string[]; gameId?: string }) {
  useGameSocket(gameId, symbols, null);
  return null;
}

const gameDetail: GameWithLeaderboard = {
  id: 'game-1',
  name: 'Test game',
  startDate: '2026-05-01T00:00:00Z',
  endDate: '2026-06-01T00:00:00Z',
  startingBalance: 10_000,
  allowShortSelling: false,
  allowLimitOrders: true,
  allowStopOrders: true,
  allowBracketOrders: true,
  allowGTC: true,
  achievementsEnabled: true,
  visibility: 'private',
  inviteCode: null,
  status: 'active',
  createdBy: 'u1',
  createdAt: '2026-04-30T00:00:00Z',
  leaderboard: [],
  viewerGamePlayerId: 'gp1',
};

const subscribeRefused = { event: 'error', data: { code: 'LIMIT_EXCEEDED', limit: 'wsSubscribes' } };

const subscribe = (symbols: string[]) => JSON.stringify({ event: 'subscribe', data: { symbols } });

// Connection lifecycle — backoff, close codes, resume, teardown — is
// openLiveSocket's and tested in tests/lib/liveSocket.test.ts. This suite
// covers what the hook adds: its path, its channel, its subscribe frame, and
// its messages.
describe('useGameSocket', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.install();
    vi.mocked(tryRefresh).mockClear();
    vi.mocked(captureException).mockClear();
    vi.mocked(toast).mockClear();
    useAuthStore.setState({ token: 'jwt-abc', user: { id: 'u1', username: 'alice', groups: [] }, ready: true });
    useLiveStore.getState().reset();
    useConnectionStore.setState({ game: 'idle', global: 'idle', retryNonce: 0 });
    // Jitter pinned to its upper bound so delays are exactly the curve.
    vi.spyOn(Math, 'random').mockReturnValue(1);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    useAuthStore.getState().clear();
  });

  /** Advances fake time without draining every pending timer. */
  async function tick(ms = 0) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  /** Renders a harness whose symbols can change, and lets the socket open. */
  async function mountOpen(symbols: string[]) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrap = (syms: string[]) => (
      <QueryClientProvider client={qc}>
        <Harness symbols={syms} />
      </QueryClientProvider>
    );
    const view = render(wrap(symbols));
    await tick(1);
    return { view, ws: FakeWebSocket.latest(), setSymbols: (syms: string[]) => view.rerender(wrap(syms)) };
  }

  describe('connection', () => {
    it('offers the token as a subprotocol, keeps it out of the URL, and sends an initial subscribe', async () => {
      const { ws } = await mountOpen(['AAPL', 'TSLA']);

      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(ws.url).toContain('/api/games/game-1/live');
      // The URL is written verbatim to proxy and process logs, so the credential
      // must never appear in it — see the server's F6/F22 regression test.
      expect(ws.url).not.toContain('jwt-abc');
      expect(ws.url).not.toContain('token=');
      expect(ws.protocols).toEqual([WS_AUTH_SUBPROTOCOL, 'jwt-abc']);
      expect(ws.sent).toEqual([subscribe(['AAPL', 'TSLA'])]);
    });

    it('tracks connection status on the game channel through open, close and unmount', async () => {
      const view = render(withQueryClient(<Harness symbols={['AAPL']} />));
      expect(useConnectionStore.getState().game).toBe('connecting');
      await tick(1);
      expect(useConnectionStore.getState().game).toBe('live');

      await act(async () => FakeWebSocket.latest().closeWith(1006));
      expect(useConnectionStore.getState().game).toBe('reconnecting');

      view.unmount();
      expect(useConnectionStore.getState().game).toBe('idle');
      expect(useConnectionStore.getState().global).toBe('idle');
    });

    it('reconnects at once on the token a credential close refreshed', async () => {
      vi.mocked(tryRefresh).mockImplementationOnce(async () => {
        useAuthStore.setState({ token: 'jwt-new' });
        return true;
      });
      await mountOpen(['AAPL']);
      await tick(WS_CREDENTIAL_STALE_AFTER_MS);
      await act(async () => FakeWebSocket.latest().closeWith(WS_POLICY_CLOSE_CODE));
      await tick(1);

      expect(FakeWebSocket.instances).toHaveLength(2);
      const ws = FakeWebSocket.latest();
      expect(ws.protocols).toEqual([WS_AUTH_SUBPROTOCOL, 'jwt-new']);
      expect(ws.sent).toEqual([subscribe(['AAPL'])]);
      expect(useConnectionStore.getState().game).toBe('live');
    });

    it('keeps one live socket under StrictMode, which runs every effect twice on mount', async () => {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <React.StrictMode>
          <QueryClientProvider client={qc}>
            <Harness symbols={['AAPL']} />
          </QueryClientProvider>
        </React.StrictMode>,
      );
      await tick(1);
      await tick(500);

      const alive = FakeWebSocket.instances.filter((ws) => ws.readyState !== FakeWebSocket.CLOSED);
      expect(alive).toHaveLength(1);
      expect(alive[0]?.sent).toEqual([subscribe(['AAPL'])]);
      expect(useConnectionStore.getState().game).toBe('live');
    });

    it('leaves no timer behind on unmount, even with a subscribe retry pending', async () => {
      const { view, ws } = await mountOpen(['AAPL']);
      act(() => ws.receive(subscribeRefused));
      view.unmount();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('live data', () => {
    const priceUpdate = (price: number) => ({
      event: 'price_update',
      data: [{ symbol: 'AAPL', price, change: 0, changePercent: 0, fetchedAt: '2026-05-12T00:00:00Z' }],
    });
    const aaplPrice = () => useLiveStore.getState().pricesBySymbol['AAPL']?.price;

    it('survives a token rotation, while the new socket connects', async () => {
      const { ws } = await mountOpen(['AAPL']);
      act(() => ws.receive(priceUpdate(200)));

      // A REST 401 elsewhere rotates the token, which replaces the socket.
      act(() => useAuthStore.setState({ token: 'jwt-rotated' }));
      expect(FakeWebSocket.instances).toHaveLength(2);
      expect(useConnectionStore.getState().game).toBe('connecting');
      expect(aaplPrice()).toBe(200);

      await tick(1);
      act(() => FakeWebSocket.latest().receive(priceUpdate(201)));
      expect(aaplPrice()).toBe(201);
    });

    it('survives a credential close and its refresh, and the pill says reconnecting meanwhile', async () => {
      let finishRefresh: () => void = () => {};
      vi.mocked(tryRefresh).mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            finishRefresh = () => {
              useAuthStore.setState({ token: 'jwt-new' });
              resolve(true);
            };
          }),
      );
      const { ws } = await mountOpen(['AAPL']);
      act(() => ws.receive(priceUpdate(200)));
      await tick(WS_CREDENTIAL_STALE_AFTER_MS);

      await act(async () => ws.closeWith(WS_POLICY_CLOSE_CODE));
      expect(useConnectionStore.getState().game).toBe('reconnecting');
      expect(aaplPrice()).toBe(200);

      await act(async () => finishRefresh());
      await tick(1);
      expect(useConnectionStore.getState().game).toBe('live');
      expect(aaplPrice()).toBe(200);
    });

    it('survives a dropped connection and its reconnect', async () => {
      const { ws } = await mountOpen(['AAPL']);
      act(() => ws.receive(priceUpdate(200)));
      await act(async () => ws.closeWith(1006));
      expect(useConnectionStore.getState().game).toBe('reconnecting');
      expect(aaplPrice()).toBe(200);
      await tick(1_000);
      await tick(1);
      expect(FakeWebSocket.instances).toHaveLength(2);
      expect(aaplPrice()).toBe(200);
    });

    it('is cleared when the game changes', async () => {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const wrap = (gameId: string) => (
        <QueryClientProvider client={qc}>
          <Harness symbols={['AAPL']} gameId={gameId} />
        </QueryClientProvider>
      );
      const view = render(wrap('game-1'));
      await tick(1);
      act(() => FakeWebSocket.latest().receive(priceUpdate(200)));

      view.rerender(wrap('game-2'));
      expect(aaplPrice()).toBeUndefined();
      expect(FakeWebSocket.latest().url).toContain('/api/games/game-2/live');
    });

    it('is cleared when the page is left', async () => {
      const { view, ws } = await mountOpen(['AAPL']);
      act(() => ws.receive(priceUpdate(200)));
      view.unmount();
      expect(aaplPrice()).toBeUndefined();
    });
  });

  describe('subscribe', () => {
    it('re-sends the current set on a reconnected socket', async () => {
      const { ws } = await mountOpen(['AAPL']);
      await act(async () => ws.closeWith(1006));
      await tick(1_000);
      await tick(1);
      expect(FakeWebSocket.instances).toHaveLength(2);
      expect(FakeWebSocket.latest().sent).toEqual([subscribe(['AAPL'])]);
    });

    it('debounces subscribe sends while the symbol set is changing', async () => {
      const { ws, setSymbols } = await mountOpen(['AAPL']);
      expect(ws.sent).toHaveLength(1); // the on-open subscribe is immediate

      setSymbols(['AAPL', 'TSLA']);
      await tick(100);
      setSymbols(['AAPL', 'TSLA', 'MSFT']);
      await tick(100);
      expect(ws.sent).toHaveLength(1);

      await tick(250);
      expect(ws.sent).toEqual([subscribe(['AAPL']), subscribe(['AAPL', 'TSLA', 'MSFT'])]);
    });

    it('does not re-send when a re-render passes an equal symbol set', async () => {
      const { ws, setSymbols } = await mountOpen(['AAPL', 'TSLA']);
      setSymbols(['TSLA', 'AAPL']);
      await tick(500);
      expect(ws.sent).toHaveLength(1);
    });

    it('re-sends a refused subscribe once the window has had time to drain', async () => {
      const { ws } = await mountOpen(['AAPL']);
      expect(ws.sent).toHaveLength(1);

      act(() => ws.receive(subscribeRefused));
      await tick(59_000);
      expect(ws.sent).toHaveLength(1);
      await tick(1_000);
      expect(ws.sent).toEqual([subscribe(['AAPL']), subscribe(['AAPL'])]);

      // Refused again: the retry re-arms rather than giving up.
      act(() => ws.receive(subscribeRefused));
      await tick(60_000);
      expect(ws.sent).toHaveLength(3);
    });

    it('holds symbol changes behind a pending retry and sends the latest set', async () => {
      const { ws, setSymbols } = await mountOpen(['AAPL']);
      act(() => ws.receive(subscribeRefused));

      setSymbols(['AAPL', 'TSLA']);
      await tick(1_000);
      expect(ws.sent).toHaveLength(1);

      await tick(59_000);
      expect(ws.sent).toEqual([subscribe(['AAPL']), subscribe(['AAPL', 'TSLA'])]);
    });

    it('drops a pending retry when the socket closes — the new socket subscribes on open', async () => {
      const { ws } = await mountOpen(['AAPL']);
      act(() => ws.receive(subscribeRefused));
      await act(async () => ws.closeWith(1006));
      await tick(1_000);
      await tick(1);
      const next = FakeWebSocket.latest();
      expect(next).not.toBe(ws);

      await tick(60_000);
      expect(next.sent).toEqual([subscribe(['AAPL'])]);
    });
  });

  describe('messages', () => {
    it('dispatches price_update events into the live store', async () => {
      const { ws } = await mountOpen(['AAPL']);
      act(() => {
        ws.receive({
          event: 'price_update',
          data: [{ symbol: 'AAPL', price: 200, change: 0, changePercent: 0, fetchedAt: '2026-05-12T00:00:00Z' }],
        });
      });
      expect(useLiveStore.getState().pricesBySymbol['AAPL']?.price).toBe(200);
    });

    // The arena's leaderboard reads `gameKeys.detail(...).leaderboard`. Before
    // this path existed the socket wrote the payload into a store nothing read,
    // and the `● LIVE` badge sat over rows that refreshed only on the viewer's
    // own mutation.
    it("moves another player's trade onto the leaderboard the panel reads", async () => {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const before: LeaderboardEntry[] = [
        { playerId: 'u1', gamePlayerId: 'gp1', username: 'alice', cashBalance: 10_000, totalValue: 10_000, rank: 1 },
        { playerId: 'u2', gamePlayerId: 'gp2', username: 'bob', cashBalance: 10_000, totalValue: 10_000, rank: 2 },
      ];
      const after: LeaderboardEntry[] = [
        { playerId: 'u2', gamePlayerId: 'gp2', username: 'bob', cashBalance: 8_200, totalValue: 10_400, rank: 1 },
        { playerId: 'u1', gamePlayerId: 'gp1', username: 'alice', cashBalance: 10_000, totalValue: 10_000, rank: 2 },
      ];
      qc.setQueryData(gameKeys.detail('game-1'), { ...gameDetail, leaderboard: before });
      render(withQueryClient(<Harness symbols={['AAPL']} />, qc));
      await tick(1);
      const ws = FakeWebSocket.latest();

      act(() => {
        ws.receive({
          event: 'trade_executed',
          data: { playerId: 'u2', symbol: 'AAPL', direction: 'buy', quantity: 10, price: 180, executedAt: '2026-05-12T00:00:00Z' },
        });
      });
      // The fill alone refetches nothing game-wide; the broadcast that follows
      // carries the new standings.
      expect(qc.getQueryState(gameKeys.detail('game-1'))?.isInvalidated).toBe(false);

      act(() => ws.receive({ event: 'leaderboard_update', data: after }));

      const detail = qc.getQueryData<GameWithLeaderboard>(gameKeys.detail('game-1'));
      expect(detail?.leaderboard).toEqual(after);
    });

    // What each event refreshes is applyGameEvent's (tests/api/gameEvents.test.ts);
    // the hook's part is handing it the signed-in user as the viewer.
    it('tells game events apart by whether the signed-in user made them', async () => {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      qc.setQueryData(tradeKeys.portfolio('game-1'), { seeded: true });
      render(withQueryClient(<Harness symbols={['AAPL']} />, qc));
      await tick(1);
      const ws = FakeWebSocket.latest();
      const orderPlacedBy = (playerId: string) => ({
        event: 'order_placed',
        data: { playerId, order: { id: 'o1', symbol: 'AAPL', direction: 'sell', quantity: 10 } },
      });

      act(() => ws.receive(orderPlacedBy('someone-else')));
      expect(qc.getQueryState(tradeKeys.portfolio('game-1'))?.isInvalidated).toBe(false);

      // The signed-in user is `u1` (see beforeEach); `playerId` on the frame is a user id.
      act(() => ws.receive(orderPlacedBy('u1')));
      expect(qc.getQueryState(tradeKeys.portfolio('game-1'))?.isInvalidated).toBe(true);
    });

    // Other players' resting orders are private: the server will stop sending
    // them, and until then nothing on screen may react to one.
    it("ignores another player's order event entirely, and toasts the viewer's own trigger", async () => {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      qc.setQueryData(tradeKeys.working('game-1'), { seeded: true });
      render(withQueryClient(<Harness symbols={['AAPL']} />, qc));
      await tick(1);
      const ws = FakeWebSocket.latest();
      const triggeredFor = (playerId: string) => ({
        event: 'order_triggered',
        data: { playerId, tradeId: 'abcdef1234', triggerPrice: 101.5 },
      });

      act(() => ws.receive(triggeredFor('someone-else')));
      expect(toast).not.toHaveBeenCalled();
      expect(qc.getQueryState(tradeKeys.working('game-1'))?.isInvalidated).toBe(false);

      act(() => ws.receive(triggeredFor('u1')));
      expect(toast).toHaveBeenCalledTimes(1);
      expect(qc.getQueryState(tradeKeys.working('game-1'))?.isInvalidated).toBe(true);
    });

    // Handlers are read from the latest render. Between a render for another
    // game and the commit that replaces the socket, the old socket is still
    // open; a frame it delivers then belongs to the old game.
    it('drops a frame from the previous game’s socket that lands before the switch commits', async () => {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      qc.setQueryData(gameKeys.detail('game-1'), gameDetail);
      qc.setQueryData(gameKeys.detail('game-2'), { ...gameDetail, id: 'game-2' });
      const standings = [
        { playerId: 'u2', gamePlayerId: 'gp2', username: 'bob', cashBalance: 1, totalValue: 1, rank: 1 },
      ];
      let oldSocket: FakeWebSocket | null = null;
      function Switching({ gameId }: { gameId: string }) {
        useGameSocket(gameId, ['AAPL'], null);
        // Rendered, not yet committed: the socket for game-1 is still open.
        if (gameId === 'game-2') oldSocket?.receive({ event: 'leaderboard_update', data: standings });
        return null;
      }
      const view = render(withQueryClient(<Switching gameId="game-1" />, qc));
      await tick(1);
      oldSocket = FakeWebSocket.latest();

      view.rerender(withQueryClient(<Switching gameId="game-2" />, qc));

      expect(qc.getQueryData<GameWithLeaderboard>(gameKeys.detail('game-2'))?.leaderboard).toEqual([]);
    });

    it('drops a malformed frame without throwing or reporting it', async () => {
      const { ws } = await mountOpen(['AAPL']);
      expect(() => ws.receiveRaw('not-json')).not.toThrow();
      expect(captureException).not.toHaveBeenCalled();
    });

    it('reports a handler that throws once, and handles the next frame on the same socket', async () => {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      qc.setQueryData(gameKeys.detail('game-1'), gameDetail);
      render(withQueryClient(<Harness symbols={['AAPL']} />, qc));
      await tick(1);
      const ws = FakeWebSocket.latest();
      vi.spyOn(qc, 'setQueryData').mockImplementationOnce(() => {
        throw new Error('boom');
      });
      const leaderboard = (rank: number) => ({
        event: 'leaderboard_update',
        data: [{ playerId: 'u1', gamePlayerId: 'gp1', username: 'alice', cashBalance: 1000, totalValue: 1000, rank }],
      });

      act(() => ws.receive(leaderboard(1)));
      expect(captureException).toHaveBeenCalledTimes(1);
      expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }), {
        boundary: 'live_socket',
        channel: 'game',
        callback: 'onMessage',
      });

      act(() => ws.receive(leaderboard(2)));
      const detail = qc.getQueryData<GameWithLeaderboard>(gameKeys.detail('game-1'));
      expect(detail?.leaderboard[0]?.rank).toBe(2);
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(useConnectionStore.getState().game).toBe('live');
    });
  });
});
