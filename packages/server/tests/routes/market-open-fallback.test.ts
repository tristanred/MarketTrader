import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../../src/db/index.js';
import { schema } from '../../src/db/index.js';
import { createTestAppWithDb } from '../helpers/app.js';
import { registerUser } from '../helpers/users.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import { MockMarketStatusProvider } from '../helpers/mock-market-status.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { runPendingOrdersTick } from '../../src/workers/pending-orders.js';
import { placeWorkingOrder } from '../../src/services/working-order.js';
import { GameLifecycle } from '../../src/services/game-lifecycle.js';
import { EventBus } from '../../src/events/bus.js';

/**
 * When the market status cannot be read, the trade route and the pending-orders
 * worker fall back in opposite directions: the route treats the market as open
 * (and fills at once), the worker as closed (and fills nothing). Both pinned;
 * which one is intended is an owner decision.
 */
describe('market status unavailable', () => {
  let app: FastifyInstance;
  let db: Db;
  let token: string;
  let gameId: string;
  const provider = new MockStockProvider();
  const marketStatus = new MockMarketStatusProvider();
  const config = RuntimeConfig.fromEnvironment({ MARKET_HOURS_MODE: 'pending' });

  beforeAll(async () => {
    provider.setQuote('MOFA', { price: 100 });
    const built = await createTestAppWithDb(provider, marketStatus, { runtimeConfig: config });
    app = built.app;
    db = built.db as unknown as Db;
    ({ token } = await registerUser(app, `mof-${Math.random().toString(36).slice(2, 8)}`));
    const res = await app.inject({
      method: 'POST',
      url: '/games',
      headers: { Authorization: `Bearer ${token}` },
      payload: {
        name: 'mof',
        startDate: '2020-01-01T00:00:00.000Z',
        endDate: '2099-01-01T00:00:00.000Z',
        startingBalance: 10000,
      },
    });
    gameId = res.json<{ id: string }>().id;
    marketStatus.setError('PROVIDER_ERROR');
  });

  afterAll(async () => {
    await app.close();
  });

  it('the trade route treats the market as open and fills a market order at once (pinned)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/games/${gameId}/trades`,
      headers: { Authorization: `Bearer ${token}` },
      payload: { symbol: 'MOFA', direction: 'buy', quantity: 1 },
    });
    expect(res.statusCode, res.body).toBe(201);
  });

  it('the worker treats the market as closed and fills nothing (pinned)', async () => {
    const [player] = await db
      .select({ id: schema.gamePlayers.id })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, gameId));
    const [order] = await placeWorkingOrder(db, {
      gamePlayerId: player!.id,
      symbol: 'MOFA',
      direction: 'buy',
      quantity: 1,
      orderType: 'limit',
      timeInForce: 'gtc',
      limitPrice: 150,
    });
    const orderId = order!.id;

    await runPendingOrdersTick({
      db,
      provider,
      marketStatusProvider: marketStatus,
      lifecycle: new GameLifecycle({ db, bus: new EventBus(), config }),
      config,
    });

    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, orderId));
    expect(row?.status).toBe('working');
  });
});
