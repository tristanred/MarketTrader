import autocannon, { type Request, type Result } from 'autocannon';
import type { LoadContext, Scenario, ScenarioResult } from '../scenario.js';
import type { Session } from '../sessions.js';

const WARMUP_SECONDS = 2;
const REQUEST_TIMEOUT_SECONDS = 30;
const JSON_BODY = { 'content-type': 'application/json' };

/** The requests one connection repeats, in order, for the player it acts as. */
type RequestsFor = (session: Session, index: number, ctx: LoadContext) => Request[];

const get = (path: string, session?: Session): Request => ({
  method: 'GET',
  path,
  ...(session ? { headers: { authorization: session.authorization } } : {}),
});

const post = (path: string, session: Session, body: unknown): Request => ({
  method: 'POST',
  path,
  headers: { authorization: session.authorization, ...JSON_BODY },
  body: JSON.stringify(body),
});

/** What a place-then-cancel pair carries from its first response to its second request. */
interface OrderContext {
  orderId: string | undefined;
}

const del = (path: string, session: Session): Request => ({
  method: 'DELETE',
  path,
  headers: { authorization: session.authorization },
});

function symbolFor(ctx: LoadContext, index: number): string {
  return ctx.world.symbols[index % ctx.world.symbols.length] ?? 'AAPL';
}

const marketBuy = (session: Session, index: number, ctx: LoadContext): Request =>
  post(`/games/${ctx.world.gameId}/trades`, session, { symbol: symbolFor(ctx, index), direction: 'buy', quantity: 1 });

/**
 * A limit buy far below the market, then its cancel. The cancel's path needs
 * the id the placement returned, which autocannon carries between the two in
 * the connection's context.
 */
function placeThenCancel(session: Session, index: number, ctx: LoadContext): Request[] {
  const trades = `/games/${ctx.world.gameId}/trades`;
  return [
    {
      ...post(trades, session, {
        symbol: symbolFor(ctx, index),
        direction: 'buy',
        quantity: 1,
        orderType: 'limit',
        timeInForce: 'gtc',
        limitPrice: 1,
      }),
      onResponse: (status, body, context) => {
        const placed = status === 202 ? (JSON.parse(body) as { orders?: { id: string }[] }) : undefined;
        (context as OrderContext).orderId = placed?.orders?.[0]?.id;
      },
    },
    {
      ...del(trades, session),
      // A placement that was refused leaves no id; the cancel then misses and
      // is counted as a non-2xx, which fails the scenario as it should.
      setupRequest: (request, context) => ({
        ...request,
        path: `${trades}/${(context as OrderContext).orderId ?? 'missing'}`,
      }),
    },
  ];
}

function watchThenUnwatch(session: Session): Request[] {
  const items = `/watchlists/${session.watchlistId}/items`;
  return [post(items, session, { symbol: 'ZZLOAD' }), del(`${items}/ZZLOAD`, session)];
}

function summarise(result: Result): ScenarioResult {
  const failures: string[] = [];
  if (result.requests.total === 0) failures.push('no request completed');
  if (result.errors > 0) failures.push(`${result.errors} connection error(s) or timeout(s)`);
  if (result.non2xx > 0) {
    const statuses = Object.entries(result.statusCodeStats ?? {})
      .filter(([code]) => !code.startsWith('2'))
      .map(([code, stat]) => `${code} x${stat.count}`)
      .join(', ');
    failures.push(`${result.non2xx} non-2xx response(s): ${statuses}`);
  }
  return {
    metrics: {
      'req/s': result.requests.average,
      'mean ms': result.latency.average,
      'p50 ms': result.latency.p50,
      'p97.5 ms': result.latency.p97_5,
      'p99 ms': result.latency.p99,
      'max ms': result.latency.max,
    },
    failures,
  };
}

function fire(ctx: LoadContext, requestsFor: RequestsFor, seconds: number): Promise<Result> {
  let next = 0;
  return autocannon({
    url: ctx.baseUrl,
    connections: ctx.connections,
    duration: seconds,
    timeout: REQUEST_TIMEOUT_SECONDS,
    // Each connection is a different player: twenty connections sharing one
    // seat would time one cash row's lock, not the route.
    setupClient: (client) => {
      const index = next++;
      const session = ctx.sessions[index % ctx.sessions.length];
      if (session) client.setRequests(requestsFor(session, index, ctx));
    },
  });
}

function httpScenario(name: string, description: string, requestsFor: RequestsFor): Scenario {
  return {
    name,
    kind: 'http',
    description,
    async run(ctx) {
      if (!ctx.smoke) await fire(ctx, requestsFor, WARMUP_SECONDS);
      return summarise(await fire(ctx, requestsFor, ctx.durationSeconds));
    },
  };
}

/** Every HTTP scenario, in the order a run executes them: reads first, then writes. */
export const httpScenarios: Scenario[] = [
  httpScenario('health', 'GET /health: the framework floor, no auth and no database', () => [get('/health')]),
  httpScenario('auth-refresh', 'POST /auth/refresh: a new access token from the cookie', (s) => [
    { method: 'POST', path: '/auth/refresh', headers: { cookie: s.refreshCookie } },
  ]),
  httpScenario('games-list', 'GET /games', (s) => [get('/games', s)]),
  httpScenario('game-detail', 'GET /games/:id: the game with its computed leaderboard', (s, _i, ctx) => [
    get(`/games/${ctx.world.gameId}`, s),
  ]),
  httpScenario('portfolio', 'GET /games/:id/portfolio: holdings with a quote each', (s, _i, ctx) => [
    get(`/games/${ctx.world.gameId}/portfolio`, s),
  ]),
  httpScenario('trades-list', 'GET /games/:id/trades', (s, _i, ctx) => [get(`/games/${ctx.world.gameId}/trades`, s)]),
  httpScenario('leaderboard-history', 'GET /games/:id/leaderboard/history?range=all', (s, _i, ctx) => [
    get(`/games/${ctx.world.gameId}/leaderboard/history?range=all`, s),
  ]),
  httpScenario('quote', 'GET /stocks/:symbol over ten symbols', (_s, i, ctx) =>
    Array.from({ length: 10 }, (_, n) => get(`/stocks/${symbolFor(ctx, i + n)}`)),
  ),
  httpScenario('stock-search', 'GET /stocks/search', () => [get('/stocks/search?q=A')]),
  httpScenario('stock-history', 'GET /stocks/:symbol/history?range=1mo', (_s, i, ctx) => [
    get(`/stocks/${symbolFor(ctx, i)}/history?range=1mo`),
  ]),
  httpScenario('watchlist-read', 'GET /watchlists', (s) => [get('/watchlists', s)]),
  httpScenario('auth-login', 'POST /auth/login: one argon2 verification per request', (s, _i, ctx) => [
    {
      method: 'POST',
      path: '/auth/login',
      headers: JSON_BODY,
      body: JSON.stringify({ username: s.username, password: ctx.world.password }),
    },
  ]),
  httpScenario('watchlist-write', 'add a watchlist item, then remove it', (s) => watchThenUnwatch(s)),
  httpScenario('trade-market', 'POST /games/:id/trades: a market buy that fills at once', (s, i, ctx) => [
    marketBuy(s, i, ctx),
  ]),
  httpScenario('order-place-cancel', 'place a resting limit buy, then cancel it', placeThenCancel),
  httpScenario('mixed-play', 'one player in a live game: mostly reads, a trade, an order placed and cancelled', (s, i, ctx) => {
    const game = `/games/${ctx.world.gameId}`;
    return [
      get(game, s),
      get(`${game}/portfolio`, s),
      get(`/stocks/${symbolFor(ctx, i)}`),
      get(`/stocks/${symbolFor(ctx, i + 1)}`),
      get(`${game}/trades`, s),
      marketBuy(s, i, ctx),
      get(game, s),
      get(`${game}/portfolio`, s),
      get('/watchlists', s),
      get(`/stocks/${symbolFor(ctx, i + 2)}/history?range=1mo`),
      ...placeThenCancel(s, i, ctx),
    ];
  }),
];
