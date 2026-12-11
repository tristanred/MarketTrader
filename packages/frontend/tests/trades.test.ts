import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { useAuthStore } from '../src/stores/authStore';
import {
  tradeKeys,
  useCancelPendingTrade,
  useCancelWorkingOrder,
  usePlaceTrade,
  useWorkingOrders,
} from '../src/api/trades';
import { gameKeys } from '../src/api/games';
import { applyGameEvent } from '../src/api/game-events';
import type { PendingTrade, WorkingOrder } from '@markettrader/shared';

function wrapper() {
  return wrapperFor(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
}

function wrapperFor(qc: QueryClient) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return React.createElement(QueryClientProvider, { client: qc }, children);
  };
}

describe('usePlaceTrade — response discrimination', () => {
  beforeEach(() => {
    useAuthStore.setState({ token: 't', user: { id: 'u', username: 'a', groups: [] }, ready: true });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    useAuthStore.getState().clear();
  });

  it('returns { kind: "executed" } on HTTP 201', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              trade: { id: 't1', symbol: 'AAPL', direction: 'buy', quantity: 1, price: 100 },
              cashBalance: 9900,
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    const { result } = renderHook(() => usePlaceTrade('g1'), { wrapper: wrapper() });
    const res = await result.current.mutateAsync({
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 1,
    });
    expect(res.kind).toBe('executed');
  });

  it('returns { kind: "pending" } when 202 body has `pending`', async () => {
    const pending: PendingTrade = {
      id: 'p1',
      gamePlayerId: 'gp',
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 1,
      reservedPrice: 100,
      reservedCash: 100,
      placedAt: '2026-05-14T00:00:00Z',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ pending }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    );
    const { result } = renderHook(() => usePlaceTrade('g1'), { wrapper: wrapper() });
    const res = await result.current.mutateAsync({
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 1,
    });
    expect(res.kind).toBe('pending');
    if (res.kind === 'pending') expect(res.pending.id).toBe('p1');
  });

  it('returns { kind: "working" } when 202 body has `orders`', async () => {
    const orders: WorkingOrder[] = [
      {
        id: 'w1',
        gamePlayerId: 'gp',
        symbol: 'AAPL',
        direction: 'buy',
        quantity: 1,
        orderType: 'limit',
        timeInForce: 'gtc',
        limitPrice: 90,
        stopPrice: null,
        stopTriggeredAt: null,
        parentTradeId: null,
        bracketRole: null,
        takeProfitPrice: null,
        stopLossPrice: null,
        expiresAt: null,
        reservedCash: 90,
        placedAt: '2026-05-14T00:00:00Z',
      },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ orders }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    );
    const { result } = renderHook(() => usePlaceTrade('g1'), { wrapper: wrapper() });
    const res = await result.current.mutateAsync({
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 1,
      orderType: 'limit',
      timeInForce: 'gtc',
      limitPrice: 90,
    });
    expect(res.kind).toBe('working');
    if (res.kind === 'working') {
      expect(res.orders).toHaveLength(1);
      expect(res.orders[0]?.orderType).toBe('limit');
    }
  });

  // Safe to resend: the route's only 401 comes from `authenticate` in onRequest,
  // before the handler, so the refused request placed nothing.
  it('refreshes an expired token and places the order once, with the new token', async () => {
    const placements: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/refresh')) {
        return new Response(
          JSON.stringify({ token: 'fresh', user: { id: 'u', username: 'a', groups: [] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      const auth = new Headers(init?.headers).get('Authorization') ?? '';
      placements.push(auth);
      if (auth !== 'Bearer fresh') return new Response('unauthorized', { status: 401 });
      return new Response(
        JSON.stringify({
          trade: { id: 't1', symbol: 'AAPL', direction: 'buy', quantity: 1, price: 100 },
          cashBalance: 9900,
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => usePlaceTrade('g1'), { wrapper: wrapper() });
    const res = await result.current.mutateAsync({ symbol: 'AAPL', direction: 'buy', quantity: 1 });

    expect(res.kind).toBe('executed');
    expect(placements).toEqual(['Bearer t', 'Bearer fresh']);
  });

  it('keeps a refused order’s body on the error it throws', async () => {
    const refusal = { code: 'LIMIT_EXCEEDED', limit: 'trades', message: 'Too many trades' };
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify(refusal), {
            status: 429,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    );
    const { result } = renderHook(() => usePlaceTrade('g1'), { wrapper: wrapper() });

    await expect(
      result.current.mutateAsync({ symbol: 'AAPL', direction: 'buy', quantity: 1 }),
    ).rejects.toMatchObject({ status: 429, body: refusal });
  });
});

describe('useWorkingOrders', () => {
  beforeEach(() => {
    useAuthStore.setState({ token: 't', user: { id: 'u', username: 'a', groups: [] }, ready: true });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    useAuthStore.getState().clear();
  });

  it('queries GET /games/:id/trades?status=working', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useWorkingOrders('g1'), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const url = String(
      (fetchMock.mock.calls as unknown as [string | URL, RequestInit?][])[0]?.[0] ?? '',
    );
    expect(url).toContain('/games/g1/trades?status=working');
  });
});

describe('trade mutations refresh what their outcome changes', () => {
  const GAME = 'g1';
  const ME = 'u';
  const seeded = [
    gameKeys.detail(GAME),
    tradeKeys.portfolio(GAME),
    tradeKeys.history(GAME),
    tradeKeys.pending(GAME),
    tradeKeys.working(GAME),
  ];

  function seededClient(): QueryClient {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    for (const key of seeded) qc.setQueryData(key, { seeded: key.join('/') });
    return qc;
  }

  function stale(qc: QueryClient): string[] {
    return seeded.filter((k) => qc.getQueryState(k)?.isInvalidated).map((k) => k.join('/'));
  }

  function snapshot(qc: QueryClient) {
    return seeded.map((k) => ({ key: k.join('/'), data: qc.getQueryData(k), state: qc.getQueryState(k)?.isInvalidated }));
  }

  function respond(status: number, body?: unknown) {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(body === undefined ? null : JSON.stringify(body), {
            status,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    );
  }

  const filled = { trade: { id: 't1', symbol: 'AAPL', direction: 'buy', quantity: 1, price: 100 }, cashBalance: 9900 };

  beforeEach(() => {
    useAuthStore.setState({ token: 't', user: { id: ME, username: 'a', groups: [] }, ready: true });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    useAuthStore.getState().clear();
  });

  // No socket is open in these tests: a mutation's effects never wait for its echo.
  it('refreshes everything of the viewer’s after an immediate fill', async () => {
    respond(201, filled);
    const qc = seededClient();
    const { result } = renderHook(() => usePlaceTrade(GAME), { wrapper: wrapperFor(qc) });
    await result.current.mutateAsync({ symbol: 'AAPL', direction: 'buy', quantity: 1 });
    expect(stale(qc)).toEqual([
      'games/detail/g1',
      'portfolio/g1',
      'trades/g1',
      'trades/g1/pending',
      'trades/g1/working',
    ]);
  });

  it('leaves executed history alone after a resting or queued order', async () => {
    respond(202, { pending: { id: 'p1' } });
    const qc = seededClient();
    const { result } = renderHook(() => usePlaceTrade(GAME), { wrapper: wrapperFor(qc) });
    await result.current.mutateAsync({ symbol: 'AAPL', direction: 'buy', quantity: 1 });
    expect(stale(qc)).toEqual(['games/detail/g1', 'portfolio/g1', 'trades/g1/pending', 'trades/g1/working']);
  });

  it('refreshes open orders, buying power and the leaderboard row after either cancel', async () => {
    for (const useCancel of [useCancelWorkingOrder, useCancelPendingTrade]) {
      respond(204);
      const qc = seededClient();
      const { result } = renderHook(() => useCancel(GAME), { wrapper: wrapperFor(qc) });
      await result.current.mutateAsync('id-1');
      expect(stale(qc)).toEqual(['games/detail/g1', 'portfolio/g1', 'trades/g1/pending', 'trades/g1/working']);
    }
  });

  // The game page is reused across /games/:id, and a pending mutation takes the
  // options of each new render — onSuccess included.
  it('refreshes the game the request was sent for when the page moves on before it answers', async () => {
    const request: { answer?: (res: Response) => void } = {};
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => (request.answer = resolve))));
    const qc = seededClient();
    for (const key of [gameKeys.detail('g2'), tradeKeys.portfolio('g2')]) qc.setQueryData(key, { seeded: true });
    const { result, rerender } = renderHook(({ gameId }) => useCancelWorkingOrder(gameId), {
      wrapper: wrapperFor(qc),
      initialProps: { gameId: GAME },
    });

    const cancelled = result.current.mutateAsync('id-1');
    await waitFor(() => expect(request.answer).toBeDefined());
    rerender({ gameId: 'g2' });
    request.answer?.(new Response(null, { status: 204 }));
    await cancelled;

    expect(stale(qc)).toEqual(['games/detail/g1', 'portfolio/g1', 'trades/g1/pending', 'trades/g1/working']);
    expect(qc.getQueryState(gameKeys.detail('g2'))?.isInvalidated).toBe(false);
    expect(qc.getQueryState(tradeKeys.portfolio('g2'))?.isInvalidated).toBe(false);
  });

  it('is unchanged by the socket echoing the same outcome afterwards', async () => {
    respond(201, filled);
    const qc = seededClient();
    const { result } = renderHook(() => usePlaceTrade(GAME), { wrapper: wrapperFor(qc) });
    await result.current.mutateAsync({ symbol: 'AAPL', direction: 'buy', quantity: 1 });
    const afterMutation = snapshot(qc);

    applyGameEvent(qc, { gameId: GAME, viewerUserId: ME }, { event: 'trade_executed', data: { playerId: ME } });

    expect(snapshot(qc)).toEqual(afterMutation);
  });
});
