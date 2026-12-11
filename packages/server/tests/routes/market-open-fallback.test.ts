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
 * worker agree that the market is closed: the route queues the order, the
 * worker fills nothing, and it settles at the next confirmed open.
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

  it('the trade route treats the market as closed and queues a market order', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/games/${gameId}/trades`,
      headers: { Authorization: `Bearer ${token}` },
      payload: { symbol: 'MOFA', direction: 'buy', quantity: 1 },
    });
    expect(res.statusCode, res.body).toBe(202);
    const { pending } = res.json<{ pending: { id: string; reservedPrice: number } }>();
    expect(pending.reservedPrice).toBe(100);
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, pending.id));
    expect(row?.status).toBe('pending');

    // It settles once the market is confirmed open.
    await runPendingOrdersTick({
      db,
      provider,
      marketStatusProvider: new MockMarketStatusProvider(),
      lifecycle: new GameLifecycle({ db, bus: new EventBus(), config }),
      config,
    });
    const [settled] = await db.select().from(schema.trades).where(eq(schema.trades.id, pending.id));
    expect(settled?.status).toBe('executed');
  });

  it('the worker treats the market as closed and fills nothing', async () => {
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

// The same reading in the mode that refuses out-of-hours orders: during a
// market-status outage it refuses them too.
describe('market status unavailable, pending orders disabled', () => {
  let app: FastifyInstance;
  const provider = new MockStockProvider();
  const marketStatus = new MockMarketStatusProvider();
  const config = RuntimeConfig.fromEnvironment({ MARKET_HOURS_MODE: 'disabled' });

  beforeAll(async () => {
    provider.setQuote('MOFB', { price: 100 });
    ({ app } = await createTestAppWithDb(provider, marketStatus, { runtimeConfig: config }));
    marketStatus.setError('PROVIDER_ERROR');
  });

  afterAll(async () => {
    await app.close();
  });

  it('refuses a market order as MARKET_CLOSED', async () => {
    const { token } = await registerUser(app, `mod-${Math.random().toString(36).slice(2, 8)}`);
    const game = await app.inject({
      method: 'POST',
      url: '/games',
      headers: { Authorization: `Bearer ${token}` },
      payload: {
        name: 'mod',
        startDate: '2020-01-01T00:00:00.000Z',
        endDate: '2099-01-01T00:00:00.000Z',
        startingBalance: 10000,
      },
    });
    const res = await app.inject({
      method: 'POST',
      url: `/games/${game.json<{ id: string }>().id}/trades`,
      headers: { Authorization: `Bearer ${token}` },
      payload: { symbol: 'MOFB', direction: 'buy', quantity: 1 },
    });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ code: 'MARKET_CLOSED' });
  });
});
