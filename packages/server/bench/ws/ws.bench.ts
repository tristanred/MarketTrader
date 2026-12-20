import type {
  LeaderboardEntry,
  LiveWsMessage,
  StockQuote,
  WsLeaderboardUpdateEvent,
  WsTradeExecutedEvent,
} from '@markettrader/shared';
import { beforeAll, describe } from 'vitest';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import type { Db } from '../../src/db/index.js';
import { CachedProvider } from '../../src/providers/index.js';
import { MockProvider } from '../../src/providers/mock.js';
import { GlobalClientRegistry } from '../../src/ws/global-registry.js';
import { createPricePollerState, pollPrices } from '../../src/ws/price-poller.js';
import { GameClientRegistry } from '../../src/ws/registry.js';
import { WS_AUTH_SUBPROTOCOL, extractSubprotocolToken } from '../../src/ws/subprotocol.js';
import { openBenchDb } from '../helpers/db.js';
import { fakeSocket, type FakeSocket } from '../helpers/fake-socket.js';
import { bench } from '../helpers/bench.js';
import { benchOptions, sized } from '../helpers/options.js';
import { SEED_SYMBOLS, seedPriceOf, seedWorld } from '../helpers/seed.js';

// Fake sockets throughout: these rows time the registries' loops and their
// JSON.stringify calls, not a network. The load scenarios use real sockets.

const FAN_OUT_SIZES = [10, 100, 1_000] as const;
const CROWD = 1_000;
const QUOTED_SYMBOLS = SEED_SYMBOLS.slice(0, 50);
const SUBSCRIBERS = 100;
const SYMBOLS_PER_SUBSCRIBER = 10;
const POLLED_SOCKETS = 50;

function fill(
  registry: GameClientRegistry,
  gameId: string,
  count: number,
  userIdOf: (i: number) => string = (i) => `user-${i}`,
): FakeSocket[] {
  const sockets = Array.from({ length: count }, () => fakeSocket());
  for (const [i, fake] of sockets.entries()) registry.add(gameId, userIdOf(i), fake.socket);
  return sockets;
}

/** Sets a socket's symbols as the live route does on a `subscribe` frame. */
function subscribe(registry: GameClientRegistry, gameId: string, fake: FakeSocket, symbols: readonly string[]): void {
  const entry = registry.getEntry(gameId, fake.socket);
  if (!entry) throw new Error('socket is not registered');
  entry.subscriptions.clear();
  for (const symbol of symbols) entry.subscriptions.add(symbol.toUpperCase());
}

function first(sockets: FakeSocket[]): FakeSocket {
  const [socket] = sockets;
  if (!socket) throw new Error('no socket registered');
  return socket;
}

function expectOneFrame(socket: FakeSocket, before: number): void {
  if (socket.sent() !== before + 1) throw new Error(`expected one frame, socket got ${socket.sent() - before}`);
}

const leaderboard: WsLeaderboardUpdateEvent = {
  event: 'leaderboard_update',
  data: Array.from(
    { length: 50 },
    (_, i): LeaderboardEntry => ({
      playerId: crypto.randomUUID(),
      gamePlayerId: crypto.randomUUID(),
      username: `player-${String(i + 1).padStart(4, '0')}`,
      cashBalance: 250_000.37 + i * 1_013.11,
      totalValue: 1_250_000.82 - i * 4_021.57,
      rank: i + 1,
    }),
  ),
};

const quotes: StockQuote[] = QUOTED_SYMBOLS.map((symbol) => ({
  symbol,
  price: seedPriceOf(symbol),
  change: 1.25,
  changePercent: 0.69,
  fetchedAt: new Date().toISOString(),
  marketState: 'REGULAR',
}));

const tradeExecuted: WsTradeExecutedEvent = {
  event: 'trade_executed',
  data: {
    playerId: 'trader',
    symbol: 'AAPL',
    direction: 'buy',
    quantity: 10,
    price: 180,
    executedAt: new Date().toISOString(),
  },
};

const indices: LiveWsMessage = {
  event: 'indices',
  data: {
    quotes: ['^GSPC', '^IXIC', '^DJI', ...SEED_SYMBOLS.slice(0, 12)].map((symbol, i) => ({
      symbol,
      last: 5_000.25 + i * 13.5,
      changeAbs: 12.5 - i,
      changePct: 0.25 - i * 0.02,
      name: `${symbol} Mock Corp.`,
    })),
    at: new Date().toISOString(),
  },
};

const accessToken = `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.${'a'.repeat(160)}.${'b'.repeat(43)}`;
const subprotocolHeader = `${WS_AUTH_SUBPROTOCOL}, ${accessToken}`;

const games = new GameClientRegistry();
const fanOut = new Map(FAN_OUT_SIZES.map((size) => [size, first(fill(games, `fan-out-${size}`, size))]));

const subscribers = fill(games, 'filtered', SUBSCRIBERS);
for (const [i, fake] of subscribers.entries()) {
  const symbols = Array.from(
    { length: SYMBOLS_PER_SUBSCRIBER },
    (_, k) => QUOTED_SYMBOLS[(i + k) % QUOTED_SYMBOLS.length] ?? 'AAPL',
  );
  subscribe(games, 'filtered', fake, symbols);
}
const firstSubscriber = first(subscribers);

// The trader's two sockets sit at either end of the crowd; the loop reads every entry regardless.
const privateCrowd = fill(games, 'private', CROWD, (i) => (i === 0 || i === CROWD - 1 ? 'trader' : `user-${i}`));
const traderSocket = first(privateCrowd);
const bystander = privateCrowd[1];

fill(games, 'churn', CROWD);
const joiner = fakeSocket();

const everyone = new GlobalClientRegistry();
const globalSockets = Array.from({ length: CROWD }, () => fakeSocket());
for (const [i, fake] of globalSockets.entries()) everyone.add(`user-${i}`, fake.socket);
const firstGlobal = first(globalSockets);

// An hour for the cached row, so no tick in it refetches; 0 for the other, so
// every tick does what a real one does once per STOCK_CACHE_TTL_MS.
const cachedConfig = RuntimeConfig.fromEnvironment({ STOCK_CACHE_TTL_MS: 3_600_000 });
const expiredConfig = RuntimeConfig.fromEnvironment({ STOCK_CACHE_TTL_MS: 0 });
const polled = new GameClientRegistry();
const pollerState = createPricePollerState();

let db: Db;
let cachedProvider: CachedProvider;
let expiredProvider: CachedProvider;
let polledSocket: FakeSocket;

beforeAll(async () => {
  db = await openBenchDb();
  const world = await seedWorld(db, {
    name: 'poller',
    players: sized(20, 2),
    holdingsPerPlayer: sized(5, 2),
    restingOrders: sized(20, 2),
  });
  const sockets = fill(polled, world.gameId, POLLED_SOCKETS, (i) => world.players[i % world.players.length]?.userId ?? '');
  for (const fake of sockets) subscribe(polled, world.gameId, fake, world.symbols);
  polledSocket = first(sockets);

  cachedProvider = new CachedProvider(db, new MockProvider(), cachedConfig);
  expiredProvider = new CachedProvider(db, new MockProvider(), expiredConfig);
  // The first poll through each provider fetches everything and gives it the market state of each symbol.
  await pollPrices(db, cachedProvider, polled, cachedConfig, undefined, pollerState);
  await pollPrices(db, expiredProvider, polled, expiredConfig, undefined, pollerState);
  if (polledSocket.sent() !== 2) throw new Error(`warm-up polls sent ${polledSocket.sent()} frames, expected 2`);
});

describe('game registry: broadcast a 50-entry leaderboard_update', () => {
  for (const [size, socket] of fanOut) {
    bench(
      `broadcast to ${size.toLocaleString('en-US')} sockets`,
      () => {
        const before = socket.sent();
        games.broadcast(`fan-out-${size}`, leaderboard);
        expectOneFrame(socket, before);
      },
      benchOptions(),
    );
  }
});

describe('game registry: private and filtered sends', () => {
  bench(
    `broadcastFiltered: ${quotes.length} quotes to ${SUBSCRIBERS} sockets subscribed to ${SYMBOLS_PER_SUBSCRIBER} symbols each`,
    () => {
      const before = firstSubscriber.sent();
      games.broadcastFiltered('filtered', quotes);
      expectOneFrame(firstSubscriber, before);
    },
    benchOptions(),
  );

  bench(
    `sendToPlayer: one player's 2 sockets among ${CROWD.toLocaleString('en-US')}`,
    () => {
      const before = traderSocket.sent();
      games.sendToPlayer('private', 'trader', tradeExecuted);
      expectOneFrame(traderSocket, before);
      if (bystander?.sent() !== 0) throw new Error('a private event reached another player');
    },
    benchOptions(),
  );

  bench(
    `add then remove one socket in a game of ${CROWD.toLocaleString('en-US')}`,
    () => {
      games.add('churn', 'joiner', joiner.socket);
      if (games.getClients('churn').size !== CROWD + 1) throw new Error('socket was not added');
      games.remove('churn', joiner.socket);
      if (games.getClients('churn').size !== CROWD) throw new Error('socket was not removed');
    },
    benchOptions(),
  );
});

describe('global registry', () => {
  bench(
    `broadcast an indices frame to ${CROWD.toLocaleString('en-US')} sockets`,
    () => {
      const before = firstGlobal.sent();
      everyone.broadcast(indices);
      expectOneFrame(firstGlobal, before);
    },
    benchOptions(),
  );
});

describe('price poller: one pollPrices call', () => {
  const label = `${sized(20, 2)} players x ${sized(5, 2)} holdings, ${sized(20, 2)} open orders, ${POLLED_SOCKETS} sockets`;

  bench(
    `quotes cached (${label})`,
    async () => {
      const before = polledSocket.sent();
      await pollPrices(db, cachedProvider, polled, cachedConfig, undefined, pollerState);
      expectOneFrame(polledSocket, before);
    },
    benchOptions(),
  );

  bench(
    `quotes expired, every symbol refetched (${label})`,
    async () => {
      const before = polledSocket.sent();
      await pollPrices(db, expiredProvider, polled, expiredConfig, undefined, pollerState);
      expectOneFrame(polledSocket, before);
    },
    benchOptions(),
  );
});

describe('upgrade', () => {
  bench(
    'extractSubprotocolToken',
    () => {
      if (extractSubprotocolToken(subprotocolHeader) !== accessToken) throw new Error('token not extracted');
    },
    benchOptions(),
  );
});
