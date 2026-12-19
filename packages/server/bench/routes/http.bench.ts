import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe } from 'vitest';
import { bearer, createBenchApp, injectOk, promoteToAdmin } from '../helpers/app.js';
import { openBenchDb } from '../helpers/db.js';
import { bench } from '../helpers/bench.js';
import { benchOptions, sized } from '../helpers/options.js';
import { seedWorld, type World } from '../helpers/seed.js';

// The whole route stack (hooks, auth, validation, handler, serialisation) through
// `app.inject`, so no socket or HTTP parser is in the measurement. The load
// scenarios in bench/load add those.

type Headers = { authorization: string };

let app: FastifyInstance;
let game: World;
let plainGame: World;
let player: Headers;
let plainPlayer: Headers;
let admin: Headers;
let watchlistId: string;

const get = (url: string, headers: Headers) => injectOk(app, { method: 'GET', url, headers });

async function placeMarket(world: World, headers: Headers, direction: 'buy' | 'sell'): Promise<void> {
  await injectOk(
    app,
    {
      method: 'POST',
      url: `/games/${world.gameId}/trades`,
      headers,
      payload: { symbol: 'AAPL', direction, quantity: 1 },
    },
    201,
  );
}

beforeAll(async () => {
  const db = await openBenchDb();
  app = await createBenchApp();

  game = await seedWorld(db, {
    name: 'http',
    players: sized(50, 4),
    holdingsPerPlayer: sized(10, 2),
    extraTradesPerPlayer: sized(20, 2),
    restingOrders: sized(50, 4),
    snapshots: sized(300, 3),
    achievementsEnabled: true,
  });
  plainGame = await seedWorld(db, { name: 'http-plain', players: 2, holdingsPerPlayer: 1 });

  const [trader, adminUser] = game.players;
  const [plainTrader] = plainGame.players;
  if (!trader || !adminUser || !plainTrader) throw new Error('seeded players missing');
  await promoteToAdmin(db, adminUser.userId);
  player = bearer(app, trader);
  admin = bearer(app, adminUser);
  plainPlayer = bearer(app, plainTrader);

  const created = await injectOk(
    app,
    { method: 'POST', url: '/watchlists', headers: player, payload: { name: 'bench list' } },
    201,
  );
  watchlistId = created.json<{ id: string }>().id;
  for (const symbol of game.symbols) {
    await injectOk(
      app,
      { method: 'POST', url: `/watchlists/${watchlistId}/items`, headers: player, payload: { symbol } },
    );
  }
});

afterAll(async () => {
  await app.orderAnnouncer.settled();
  await app.close();
});

describe('routes: public reads', () => {
  bench('GET /health', async () => void (await injectOk(app, { method: 'GET', url: '/health' })), benchOptions());
  bench('GET /market/status', async () => void (await injectOk(app, { method: 'GET', url: '/market/status' })), benchOptions());
  bench('GET /stocks/:symbol', async () => void (await injectOk(app, { method: 'GET', url: '/stocks/AAPL' })), benchOptions());
  bench('GET /stocks/:symbol/details', async () => void (await injectOk(app, { method: 'GET', url: '/stocks/AAPL/details' })), benchOptions());
  bench('GET /stocks/:symbol/history (1mo)', async () => void (await injectOk(app, { method: 'GET', url: '/stocks/AAPL/history?range=1mo' })), benchOptions());
  bench('GET /stocks/search', async () => void (await injectOk(app, { method: 'GET', url: '/stocks/search?q=A' })), benchOptions());
});

describe('routes: player reads', () => {
  bench('GET /games', async () => void (await get('/games', player)), benchOptions());
  bench('GET /games/:id (leaderboard)', async () => void (await get(`/games/${game.gameId}`, player)), benchOptions());
  bench('GET /games/:id/portfolio', async () => void (await get(`/games/${game.gameId}/portfolio`, player)), benchOptions());
  bench('GET /games/:id/trades', async () => void (await get(`/games/${game.gameId}/trades`, player)), benchOptions());
  bench(
    'GET /games/:id/leaderboard/history (all)',
    async () => void (await get(`/games/${game.gameId}/leaderboard/history?range=all`, player)),
    benchOptions(),
  );
  bench('GET /games/:id/discover', async () => void (await get(`/games/${game.gameId}/discover`, player)), benchOptions());
  bench('GET /games/:id/achievements', async () => void (await get(`/games/${game.gameId}/achievements`, player)), benchOptions());
  bench('GET /watchlists', async () => void (await get('/watchlists', player)), benchOptions());
});

describe('routes: player writes', () => {
  bench('POST trade: market buy (achievements on)', () => placeMarket(game, player, 'buy'), benchOptions());
  bench('POST trade: market buy (achievements off)', () => placeMarket(plainGame, plainPlayer, 'buy'), benchOptions());
  bench(
    'POST trade: market buy then sell (2 requests)',
    async () => {
      await placeMarket(plainGame, plainPlayer, 'buy');
      await placeMarket(plainGame, plainPlayer, 'sell');
    },
    benchOptions(),
  );
  bench(
    'limit order: place then cancel (2 requests)',
    async () => {
      const placed = await injectOk(
        app,
        {
          method: 'POST',
          url: `/games/${game.gameId}/trades`,
          headers: player,
          payload: { symbol: 'MSFT', direction: 'buy', quantity: 1, orderType: 'limit', timeInForce: 'gtc', limitPrice: 210 },
        },
        202,
      );
      const [order] = placed.json<{ orders: { id: string }[] }>().orders;
      if (!order) throw new Error('limit order not returned');
      await injectOk(app, { method: 'DELETE', url: `/games/${game.gameId}/trades/${order.id}`, headers: player }, 204);
    },
    benchOptions(),
  );
  bench(
    'watchlist item: add then remove (2 requests)',
    async () => {
      await injectOk(
        app,
        { method: 'POST', url: `/watchlists/${watchlistId}/items`, headers: player, payload: { symbol: 'ZZBENCH' } },
      );
      await injectOk(app, { method: 'DELETE', url: `/watchlists/${watchlistId}/items/ZZBENCH`, headers: player });
    },
    benchOptions(),
  );
});

describe('routes: admin reads', () => {
  bench('GET /admin/stats', async () => void (await get('/admin/stats', admin)), benchOptions());
  bench('GET /admin/users', async () => void (await get('/admin/users', admin)), benchOptions());
  bench('GET /admin/games', async () => void (await get('/admin/games', admin)), benchOptions());
  bench(
    'GET /admin/limits/top',
    async () => void (await get('/admin/limits/top?window=24h&metric=requests', admin)),
    benchOptions(),
  );
});
