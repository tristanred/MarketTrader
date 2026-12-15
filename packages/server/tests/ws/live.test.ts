import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import WebSocket from 'ws';
import type { AddressInfo } from 'net';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { createTestDb } from '../helpers/app.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import { WS_AUTH_SUBPROTOCOL } from '../../src/ws/subprotocol.js';

// ─── helpers ──────────────────────────────────────────────────────────────────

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
      name: 'WS Test Game',
      startDate: '2020-01-01T00:00:00.000Z',
      endDate: '2099-01-01T00:00:00.000Z',
      startingBalance: 10000,
    },
  });
  return res.json<{ id: string }>();
}

function connectWs(port: number, gameId: string, token?: string): WebSocket {
  const url = `ws://127.0.0.1:${port}/games/${gameId}/live`;
  // The credential is offered as a subprotocol, never in the URL — see
  // tests/security/f06-f22-ws-token-not-in-query.test.ts.
  return token
    ? new WebSocket(url, [WS_AUTH_SUBPROTOCOL, token])
    : new WebSocket(url);
}

function waitForOpen(ws: WebSocket, ms = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WS open timeout')), ms);
    ws.once('open', () => { clearTimeout(t); resolve(); });
    ws.once('error', (e) => { clearTimeout(t); reject(e); });
  });
}

function waitForClose(ws: WebSocket, ms = 2000): Promise<number> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WS close timeout')), ms);
    ws.once('close', (code) => { clearTimeout(t); resolve(code); });
  });
}

function waitForMessage(ws: WebSocket, ms = 3000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WS message timeout')), ms);
    ws.once('message', (data) => { clearTimeout(t); resolve(JSON.parse(data.toString())); });
  });
}

function waitForEvent(ws: WebSocket, eventName: string, ms = 3000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${eventName}`)), ms);
    const handler = (data: Buffer) => {
      const msg = JSON.parse(data.toString()) as { event: string };
      if (msg.event === eventName) {
        clearTimeout(t);
        ws.off('message', handler);
        resolve(msg);
      }
    };
    ws.on('message', handler);
  });
}

// ─── tests ────────────────────────────────────────────────────────────────────

describe('GET /games/:id/live (WebSocket)', () => {
  let app: FastifyInstance;
  let port: number;
  let token: string;
  let userId: string;
  let gameId: string;

  beforeAll(async () => {
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 150 });
    const db = await createTestDb();
    app = await buildApp({ db, provider, logger: false, disablePoller: true, limits: { disabled: true }, leaderboardThrottleMs: 0 });
    await app.listen({ port: 0, host: '127.0.0.1' });
    port = (app.server.address() as AddressInfo).port;
    ({ token, userId } = await registerUser(app, 'wsuser1'));
    ({ id: gameId } = await createActiveGame(app, token));
  });

  afterAll(async () => {
    await app.close();
  });

  it('accepts a valid authenticated member connection', async () => {
    const ws = connectWs(port, gameId, token);
    await waitForOpen(ws);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
    await waitForClose(ws);
  });

  it('closes with code 1008 when no token is provided', async () => {
    const ws = connectWs(port, gameId);
    const code = await waitForClose(ws);
    expect(code).toBe(1008);
  });

  it('closes with code 1008 when token is invalid', async () => {
    const ws = connectWs(port, gameId, 'not-a-valid-jwt');
    const code = await waitForClose(ws);
    expect(code).toBe(1008);
  });

  it('closes with code 1008 when a refresh token is presented (not an access token)', async () => {
    // A structurally valid refresh token (same secret, type:'refresh') must be
    // rejected — only the 15-minute access token may authenticate a socket.
    const refreshToken = app.jwt.sign(
      { id: 'whoever', username: 'wsuser1', type: 'refresh' },
      { expiresIn: '7d' },
    );
    const ws = connectWs(port, gameId, refreshToken);
    const code = await waitForClose(ws);
    expect(code).toBe(1008);
  });

  it('closes with code 1008 when the token carries no type claim', async () => {
    // Shape of every access token minted before the type claim existed. Names
    // the real member so game membership cannot be what rejects it — the
    // missing type claim has to be, and an unstamped token fails closed.
    const untyped = app.jwt.sign({ id: userId, username: 'wsuser1' }, { expiresIn: '15m' });
    const ws = connectWs(port, gameId, untyped);
    const code = await waitForClose(ws);
    expect(code).toBe(1008);
  });

  it('closes with code 1008 when user is not a member of the game', async () => {
    const { token: otherToken } = await registerUser(app, 'wsuser2');
    const ws = connectWs(port, gameId, otherToken);
    const code = await waitForClose(ws);
    expect(code).toBe(1008);
  });

  it('stays connected after sending a subscribe message', async () => {
    const ws = connectWs(port, gameId, token);
    await waitForOpen(ws);
    ws.send(JSON.stringify({ event: 'subscribe', data: { symbols: ['AAPL'] } }));
    await new Promise((r) => setTimeout(r, 100));
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
    await waitForClose(ws);
  });

  it('receives trade_executed event when a trade is placed in the game', async () => {
    const ws = connectWs(port, gameId, token);
    await waitForOpen(ws);

    const msgPromise = waitForMessage(ws);
    await app.inject({
      method: 'POST',
      url: `/games/${gameId}/trades`,
      headers: { Authorization: `Bearer ${token}` },
      payload: { symbol: 'AAPL', direction: 'buy', quantity: 1 },
    });

    const msg = await msgPromise;
    expect(msg).toMatchObject({ event: 'trade_executed', data: { symbol: 'AAPL' } });

    ws.close();
    await waitForClose(ws);
  });

  it('receives leaderboard_update event after a trade', async () => {
    const ws = connectWs(port, gameId, token);
    await waitForOpen(ws);

    const lbPromise = waitForEvent(ws, 'leaderboard_update');
    await app.inject({
      method: 'POST',
      url: `/games/${gameId}/trades`,
      headers: { Authorization: `Bearer ${token}` },
      payload: { symbol: 'AAPL', direction: 'buy', quantity: 1 },
    });

    const lb = (await lbPromise) as { event: string; data: Array<{ rank: number }> };
    expect(lb.data.length).toBeGreaterThan(0);
    expect(lb.data[0]!.rank).toBe(1);

    ws.close();
    await waitForClose(ws);
  });
});

describe('leaderboard_update after a burst of trades', () => {
  const THROTTLE_MS = 300;
  let app: FastifyInstance;
  let port: number;
  let token: string;
  let gameId: string;

  beforeAll(async () => {
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 150 });
    const db = await createTestDb();
    app = await buildApp({ db, provider, logger: false, disablePoller: true, limits: { disabled: true }, leaderboardThrottleMs: THROTTLE_MS });
    await app.listen({ port: 0, host: '127.0.0.1' });
    port = (app.server.address() as AddressInfo).port;
    ({ token } = await registerUser(app, 'wsburst1'));
    ({ id: gameId } = await createActiveGame(app, token));
  });

  afterAll(async () => {
    await app.close();
  });

  it('still broadcasts the standings left by the last trade', async () => {
    const ws = connectWs(port, gameId, token);
    await waitForOpen(ws);
    const updates: Array<Array<{ cashBalance: number }>> = [];
    ws.on('message', (data: Buffer) => {
      const msg = JSON.parse(data.toString()) as { event: string; data: Array<{ cashBalance: number }> };
      if (msg.event === 'leaderboard_update') updates.push(msg.data);
    });

    const buy = () =>
      app.inject({
        method: 'POST',
        url: `/games/${gameId}/trades`,
        headers: { Authorization: `Bearer ${token}` },
        payload: { symbol: 'AAPL', direction: 'buy', quantity: 1 },
      });
    expect((await buy()).statusCode).toBe(201);
    expect((await buy()).statusCode).toBe(201);

    await expect.poll(() => updates.length, { timeout: THROTTLE_MS * 10 }).toBe(2);
    // Two shares at 150 out of 10,000: the second trade is in the last frame.
    expect(updates[1]![0]!.cashBalance).toBe(9_700);

    ws.close();
    await waitForClose(ws);
  });
});
