import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import WebSocket from 'ws';
import type { AddressInfo } from 'net';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { createTestDb, registerAdmin } from '../helpers/app.js';
import { registerUser } from '../helpers/users.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import { MockMarketStatusProvider } from '../helpers/mock-market-status.js';
import { WS_AUTH_SUBPROTOCOL } from '../../src/ws/subprotocol.js';
import { WS_POLICY_CLOSE_CODE } from '../../src/ws/close-codes.js';
import { env } from '../../src/env.js';

async function open(port: number, gameId: string, token: string): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/games/${gameId}/live`, [WS_AUTH_SUBPROTOCOL, token]);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return ws;
}

function closeOf(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => ws.once('close', (code: number, reason: Buffer) => resolve({ code, reason: reason.toString() })));
}

/**
 * A player an admin removes from a game loses its live sockets for that game at
 * once, with the 1008 the revalidation sweep would send, instead of hearing the
 * game's leaderboard until the next sweep. Other players' sockets stay open.
 */
describe('removing a player closes their sockets for the game', () => {
  let app: FastifyInstance;
  let port: number;

  beforeAll(async () => {
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 150 });
    app = await buildApp({
      db: await createTestDb(),
      provider,
      marketStatusProvider: new MockMarketStatusProvider(),
      logger: false,
      disableBackgroundWork: true,
      disableRateLimit: true,
      limits: { disabled: true },
      leaderboardThrottleMs: 0,
      llmClient: null,
      analytics: null,
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    port = (app.server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await app.close();
  });

  it('closes the removed player’s sockets with 1008 and leaves the others open', async () => {
    // The sweep would close it too, but not within this test.
    expect(env.WS_REVALIDATE_INTERVAL_MS).toBeGreaterThanOrEqual(10_000);
    const owner = await registerUser(app, 'removal-owner');
    const removed = await registerUser(app, 'removal-player');
    const admin = await registerAdmin(app, 'removal-admin');
    const created = await app.inject({
      method: 'POST',
      url: '/games',
      headers: owner.headers,
      payload: {
        name: 'removal',
        startDate: '2020-01-01T00:00:00.000Z',
        endDate: '2099-01-01T00:00:00.000Z',
        startingBalance: 10_000,
        visibility: 'public',
      },
    });
    const gameId = created.json<{ id: string }>().id;
    const joined = await app.inject({ method: 'POST', url: `/games/${gameId}/join`, headers: removed.headers, payload: {} });
    expect(joined.statusCode, joined.body).toBe(201);
    const playerId = joined.json<{ playerId: string }>().playerId;

    const ownerSocket = await open(port, gameId, owner.token);
    const removedSockets = [await open(port, gameId, removed.token), await open(port, gameId, removed.token)];
    const closes = removedSockets.map(closeOf);

    const res = await app.inject({
      method: 'DELETE',
      url: `/admin/games/${gameId}/players/${playerId}`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    expect(res.statusCode, res.body).toBe(204);

    const deadline = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('sockets not closed')), 2_000));
    for (const close of await Promise.race([Promise.all(closes), deadline])) {
      expect(close.code).toBe(WS_POLICY_CLOSE_CODE);
    }
    expect(ownerSocket.readyState).toBe(WebSocket.OPEN);
    ownerSocket.close();
  });
});
