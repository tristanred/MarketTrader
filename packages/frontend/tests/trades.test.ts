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
    for (const key of seeded) qc.setQueryData(key, { seeded: true });
    return qc;
  }

  function stale(qc: QueryClient): string[] {
    return seeded.filter((k) => qc.getQueryState(k)?.isInvalidated).map((k) => k.join('/'));
  }

  /** What the socket's echo of the same outcome would refresh. */
  function staleAfterOwn(event: 'trade_executed' | 'order_placed' | 'order_cancelled'): string[] {
    const qc = seededClient();
    applyGameEvent(qc, { gameId: GAME, viewerUserId: ME }, { event, data: { playerId: ME } });
    return stale(qc);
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

  beforeEach(() => {
    useAuthStore.setState({ token: 't', user: { id: ME, username: 'a', groups: [] }, ready: true });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    useAuthStore.getState().clear();
  });

  it('treats an immediate fill as the viewer’s own trade_executed', async () => {
    respond(201, { trade: { id: 't1', symbol: 'AAPL', direction: 'buy', quantity: 1, price: 100 }, cashBalance: 9900 });
    const qc = seededClient();
    const { result } = renderHook(() => usePlaceTrade(GAME), { wrapper: wrapperFor(qc) });
    await result.current.mutateAsync({ symbol: 'AAPL', direction: 'buy', quantity: 1 });
    expect(stale(qc)).toEqual(staleAfterOwn('trade_executed'));
    expect(stale(qc)).toContain(gameKeys.detail(GAME).join('/'));
  });

  it('treats a resting or queued order as the viewer’s own order_placed, leaving executed history alone', async () => {
    respond(202, { pending: { id: 'p1' } });
    const qc = seededClient();
    const { result } = renderHook(() => usePlaceTrade(GAME), { wrapper: wrapperFor(qc) });
    await result.current.mutateAsync({ symbol: 'AAPL', direction: 'buy', quantity: 1 });
    expect(stale(qc)).toEqual(staleAfterOwn('order_placed'));
    expect(stale(qc)).not.toContain(tradeKeys.history(GAME).join('/'));
  });

  it('treats either cancel as the viewer’s own order_cancelled', async () => {
    for (const useCancel of [useCancelWorkingOrder, useCancelPendingTrade]) {
      respond(204);
      const qc = seededClient();
      const { result } = renderHook(() => useCancel(GAME), { wrapper: wrapperFor(qc) });
      await result.current.mutateAsync('id-1');
      expect(stale(qc)).toEqual(staleAfterOwn('order_cancelled'));
      expect(stale(qc)).toContain(gameKeys.detail(GAME).join('/'));
    }
  });
});
