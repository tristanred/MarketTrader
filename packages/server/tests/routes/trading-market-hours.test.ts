import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestApp, createTestAppWithDb } from '../helpers/app.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import { MockMarketStatusProvider } from '../helpers/mock-market-status.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';

async function registerUser(app: FastifyInstance, username: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { username, password: 'password123' },
  });
  const body = res.json<{ token: string; user: { id: string } }>();
  return { token: body.token, userId: body.user.id };
}

async function createActiveGame(app: FastifyInstance, token: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/games',
    headers: { Authorization: `Bearer ${token}` },
    payload: {
      name: 'g',
      startDate: '2020-01-01T00:00:00.000Z',
      endDate: '2099-01-01T00:00:00.000Z',
      startingBalance: 10000,
    },
  });
  return res.json<{ id: string }>();
}

describe('POST /games/:id/trades — MARKET_HOURS_MODE=disabled', () => {
  let app: FastifyInstance;
  let token: string;
  let gameId: string;
  let marketStatus: MockMarketStatusProvider;

  beforeAll(async () => {
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 100 });
    marketStatus = new MockMarketStatusProvider();
    marketStatus.setResult({ state: 'CLOSED' });
    app = await createTestApp(provider, marketStatus, {
      runtimeConfig: RuntimeConfig.fromEnvironment({ MARKET_HOURS_MODE: 'disabled' }),
    });
    ({ token } = await registerUser(app, 'trader-mhd'));
    ({ id: gameId } = await createActiveGame(app, token));
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns 409 MARKET_CLOSED when market is closed', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/games/${gameId}/trades`,
      headers: { Authorization: `Bearer ${token}` },
      payload: { symbol: 'AAPL', direction: 'buy', quantity: 1 },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json<{ code: string }>().code).toBe('MARKET_CLOSED');
  });

  it('fills normally when market is REGULAR', async () => {
    marketStatus.setResult({ state: 'REGULAR' });
    const res = await app.inject({
      method: 'POST',
      url: `/games/${gameId}/trades`,
      headers: { Authorization: `Bearer ${token}` },
      payload: { symbol: 'AAPL', direction: 'buy', quantity: 1 },
    });
    expect(res.statusCode).toBe(201);
  });
});

describe('POST /games/:id/trades — MARKET_HOURS_MODE=pending', () => {
  let app: FastifyInstance;
  let token: string;
  let gameId: string;
  let marketStatus: MockMarketStatusProvider;

  beforeAll(async () => {
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 100 });
    marketStatus = new MockMarketStatusProvider();
    marketStatus.setResult({ state: 'CLOSED' });
    app = await createTestApp(provider, marketStatus, {
      runtimeConfig: RuntimeConfig.fromEnvironment({ MARKET_HOURS_MODE: 'pending' }),
    });
    ({ token } = await registerUser(app, 'trader-mhp'));
    ({ id: gameId } = await createActiveGame(app, token));
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns 202 with pending body and reserves cash', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/games/${gameId}/trades`,
      headers: { Authorization: `Bearer ${token}` },
      payload: { symbol: 'AAPL', direction: 'buy', quantity: 3 },
    });
    expect(res.statusCode).toBe(202);
    const body = res.json<{
      pending: { symbol: string; quantity: number; reservedPrice: number; reservedCash: number };
    }>();
    expect(body.pending.symbol).toBe('AAPL');
    expect(body.pending.quantity).toBe(3);
    expect(body.pending.reservedPrice).toBe(100);
    expect(body.pending.reservedCash).toBe(300);

    const portfolioRes = await app.inject({
      method: 'GET',
      url: `/games/${gameId}/portfolio`,
      headers: { Authorization: `Bearer ${token}` },
    });
    const portfolio = portfolioRes.json<{
      cashBalance: number;
      totalValue: number;
      reservedValue: number;
    }>();
    expect(portfolio.cashBalance).toBe(9700);
    // The 300 reserved cash should be added back so totalValue still equals
    // the starting balance — a queued buy must not look like a loss.
    expect(portfolio.reservedValue).toBe(300);
    expect(portfolio.totalValue).toBe(10000);
  });

  it('lists pending orders via GET /games/:id/trades/pending', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/games/${gameId}/trades/pending`,
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<Array<{ symbol: string }>>();
    expect(body.length).toBeGreaterThan(0);
    expect(body[0]?.symbol).toBe('AAPL');
  });

  it('cancels a pending order, refunding cash', async () => {
    const list = await app.inject({
      method: 'GET',
      url: `/games/${gameId}/trades/pending`,
      headers: { Authorization: `Bearer ${token}` },
    });
    const pendingId = list.json<Array<{ id: string }>>()[0]?.id;
    if (!pendingId) throw new Error('no pending order to cancel');

    const del = await app.inject({
      method: 'DELETE',
      url: `/games/${gameId}/trades/pending/${pendingId}`,
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(del.statusCode).toBe(204);

    const portfolioRes = await app.inject({
      method: 'GET',
      url: `/games/${gameId}/portfolio`,
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(portfolioRes.json<{ cashBalance: number }>().cashBalance).toBe(10000);
  });

  it('does not include pending rows in executed trade history', async () => {
    await app.inject({
      method: 'POST',
      url: `/games/${gameId}/trades`,
      headers: { Authorization: `Bearer ${token}` },
      payload: { symbol: 'AAPL', direction: 'buy', quantity: 1 },
    });
    const history = await app.inject({
      method: 'GET',
      url: `/games/${gameId}/trades`,
      headers: { Authorization: `Bearer ${token}` },
    });
    const trades = history.json<unknown[]>();
    // Either empty or all executed — the pending row we just placed must not appear.
    for (const t of trades) {
      expect((t as { price: unknown }).price).not.toBeNull();
    }
  });
});

describe('MARKET_HOURS_INCLUDE_EXTENDED gates PRE/POST', () => {
  let app: FastifyInstance;
  let config: RuntimeConfig;
  let token: string;
  let gameId: string;
  let marketStatus: MockMarketStatusProvider;

  beforeEach(async () => {
    // Tuesday 2026-12-08 08:00 ET: the gate checks the quote against the clock's
    // pre-market window, so the clock has to be inside one.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-08T13:00:00Z'));
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 100 });
    marketStatus = new MockMarketStatusProvider();
    marketStatus.setResult({ state: 'PRE' });
    ({ app, config } = await createTestAppWithDb(provider, marketStatus, {
      runtimeConfig: RuntimeConfig.fromEnvironment({
        MARKET_HOURS_MODE: 'disabled',
        MARKET_HOURS_INCLUDE_EXTENDED: true,
      }),
    }));
    ({ token } = await registerUser(app, `tr-ext-${Math.random().toString(36).slice(2, 8)}`));
    ({ id: gameId } = await createActiveGame(app, token));
  });

  afterEach(async () => {
    await app.close();
    vi.useRealTimers();
  });

  it('allows trade during PRE when extended hours are enabled', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/games/${gameId}/trades`,
      headers: { Authorization: `Bearer ${token}` },
      payload: { symbol: 'AAPL', direction: 'buy', quantity: 1 },
    });
    expect(res.statusCode).toBe(201);
  });

  it('blocks trade during PRE when extended hours are disabled', async () => {
    config.set('MARKET_HOURS_INCLUDE_EXTENDED', false);
    const res = await app.inject({
      method: 'POST',
      url: `/games/${gameId}/trades`,
      headers: { Authorization: `Bearer ${token}` },
      payload: { symbol: 'AAPL', direction: 'buy', quantity: 1 },
    });
    expect(res.statusCode).toBe(409);
  });
});

describe('MARKET_HOURS_INCLUDE_OVERNIGHT gates the night session', () => {
  // Tuesday 2026-12-08 22:00 ET: the night session, two days after the 23/5 launch.
  const NOW = new Date('2026-12-09T03:00:00Z');
  const NIGHT_PRINT = {
    price: 107,
    priceAt: '2026-12-09T02:45:00.000Z',
    priceSession: 'OVERNIGHT' as const,
  };
  const LAST_AFTER_HOURS_PRINT = {
    price: 105,
    priceAt: '2026-12-09T00:59:00.000Z',
    priceSession: 'POST' as const,
  };

  let app: FastifyInstance;
  let config: RuntimeConfig;
  let token: string;
  let gameId: string;
  let provider: MockStockProvider;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    provider = new MockStockProvider();
    const marketStatus = new MockMarketStatusProvider();
    marketStatus.setResult({ state: 'OVERNIGHT' });
    ({ app, config } = await createTestAppWithDb(provider, marketStatus, {
      runtimeConfig: RuntimeConfig.fromEnvironment({
        MARKET_HOURS_MODE: 'pending',
        MARKET_HOURS_INCLUDE_EXTENDED: true,
        MARKET_HOURS_INCLUDE_OVERNIGHT: true,
      }),
    }));
    ({ token } = await registerUser(app, `tr-night-${Math.random().toString(36).slice(2, 8)}`));
    ({ id: gameId } = await createActiveGame(app, token));
  });

  afterEach(async () => {
    await app.close();
    vi.useRealTimers();
  });

  const buy = () =>
    app.inject({
      method: 'POST',
      url: `/games/${gameId}/trades`,
      headers: { Authorization: `Bearer ${token}` },
      payload: { symbol: 'AAPL', direction: 'buy', quantity: 1 },
    });

  it('fills at a price printed tonight', async () => {
    provider.setQuote('AAPL', NIGHT_PRINT);

    const res = await buy();

    expect(res.statusCode).toBe(201);
    expect(Number(res.json<{ trade: { price: number } }>().trade.price)).toBe(107);
  });

  it('queues when the newest price is from the after-hours session', async () => {
    provider.setQuote('AAPL', LAST_AFTER_HOURS_PRINT);

    expect((await buy()).statusCode).toBe(202);
  });

  it('queues even at a night price when night trading is off', async () => {
    config.set('MARKET_HOURS_INCLUDE_OVERNIGHT', false);
    provider.setQuote('AAPL', NIGHT_PRINT);

    expect((await buy()).statusCode).toBe(202);
  });
});

describe('extended-hours fills need a price printed in the open session', () => {
  // Tuesday 2026-12-08 19:50 ET: late after-hours, two days after the 23/5 launch.
  const NOW = new Date('2026-12-09T00:50:00Z');
  const AFTER_HOURS_PRINT = {
    price: 105,
    priceAt: '2026-12-09T00:30:00.000Z',
    priceSession: 'POST' as const,
  };
  // Yahoo stamps the closing print a few minutes after 16:00 ET.
  const REGULAR_CLOSE = {
    price: 100,
    priceAt: '2026-12-08T21:04:00.000Z',
    priceSession: 'REGULAR' as const,
  };

  let app: FastifyInstance;
  let config: RuntimeConfig;
  let token: string;
  let gameId: string;
  let provider: MockStockProvider;
  let marketStatus: MockMarketStatusProvider;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    provider = new MockStockProvider();
    marketStatus = new MockMarketStatusProvider();
    marketStatus.setResult({ state: 'POST' });
    ({ app, config } = await createTestAppWithDb(provider, marketStatus, {
      runtimeConfig: RuntimeConfig.fromEnvironment({
        MARKET_HOURS_MODE: 'pending',
        MARKET_HOURS_INCLUDE_EXTENDED: true,
      }),
    }));
    ({ token } = await registerUser(app, `tr-gate-${Math.random().toString(36).slice(2, 8)}`));
    ({ id: gameId } = await createActiveGame(app, token));
  });

  afterEach(async () => {
    await app.close();
    vi.useRealTimers();
  });

  const buy = () =>
    app.inject({
      method: 'POST',
      url: `/games/${gameId}/trades`,
      headers: { Authorization: `Bearer ${token}` },
      payload: { symbol: 'AAPL', direction: 'buy', quantity: 1 },
    });

  it('fills at the after-hours price when it was printed this session', async () => {
    provider.setQuote('AAPL', AFTER_HOURS_PRINT);

    const res = await buy();

    expect(res.statusCode).toBe(201);
    expect(Number(res.json<{ trade: { price: number } }>().trade.price)).toBe(105);
  });

  it('queues the order when the only price is the regular close', async () => {
    provider.setQuote('AAPL', REGULAR_CLOSE);

    const res = await buy();

    expect(res.statusCode).toBe(202);
    expect(res.json<{ pending?: { reservedPrice: number } }>().pending?.reservedPrice).toBe(100);
  });

  it('rejects with NO_SESSION_PRICE when queueing is disabled', async () => {
    config.set('MARKET_HOURS_MODE', 'disabled');
    provider.setQuote('AAPL', REGULAR_CLOSE);

    const res = await buy();

    expect(res.statusCode).toBe(409);
    expect(res.json<{ code: string }>().code).toBe('NO_SESSION_PRICE');
  });

  it('goes by the schedule when the market status lookup fails', async () => {
    config.set('MARKET_HOURS_MODE', 'disabled');
    marketStatus.setError('PROVIDER_ERROR');
    provider.setQuote('AAPL', AFTER_HOURS_PRINT);

    expect((await buy()).statusCode).toBe(201);

    // 20:01 ET: the evening pause, no session on the schedule. (Kept within the
    // access token's 15 minutes.)
    vi.setSystemTime(new Date('2026-12-09T01:01:00Z'));
    const closed = await buy();
    expect(closed.statusCode).toBe(409);
    expect(closed.json<{ code: string }>().code).toBe('MARKET_CLOSED');
  });
});
