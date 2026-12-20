import type { DiscoverItem, MarketMoverKind, StockQuote } from '@markettrader/shared';
import { count } from 'drizzle-orm';
import { afterAll, beforeAll, describe } from 'vitest';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { schema, type Db } from '../../src/db/index.js';
import { EventBus } from '../../src/events/bus.js';
import { UsageTracker, type UsageSubject } from '../../src/limits/usage-tracker.js';
import { CachedProvider } from '../../src/providers/index.js';
import { CachedMarketStatus, MockMarketStatus } from '../../src/providers/market-status/index.js';
import { MockProvider } from '../../src/providers/mock.js';
import { GameLifecycle } from '../../src/services/game-lifecycle.js';
import { orderIsOpen } from '../../src/services/open-order.js';
import { OrderAnnouncer } from '../../src/services/order-announcer.js';
import { EndedGameCursor, SweepRotation } from '../../src/services/order-lifecycle.js';
import { runDiscoverTick } from '../../src/workers/discover.js';
import { runPendingOrdersTick } from '../../src/workers/pending-orders.js';
import { runPortfolioSnapshotTick } from '../../src/workers/portfolio-snapshot.js';
import { runAnalysisPruneTick } from '../../src/workers/stock-analysis-prune.js';
import { runUsageRollupTick } from '../../src/workers/usage-rollup.js';
import { GameClientRegistry } from '../../src/ws/registry.js';
import { openBenchDb } from '../helpers/db.js';
import { bench } from '../helpers/bench.js';
import { benchOptions, sized } from '../helpers/options.js';
import { SEED_SYMBOLS, seedWorld } from '../helpers/seed.js';

// Each row is one tick, called by hand with the dependencies `buildApp` gives
// the worker. No app is built, so no timer and no other tick runs beside it.

const GAMES = sized(5, 2);
const PLAYERS_PER_GAME = sized(10, 2);
const SEATS = GAMES * PLAYERS_PER_GAME;
const RESTING_ORDERS = sized(100, 5);
const ORDER_SYMBOLS = Math.min(RESTING_ORDERS, SEED_SYMBOLS.length);
const USAGE_USERS = sized(100, 10);
const USAGE_ROUTES = [
  'GET /games',
  'GET /games/:id',
  'GET /games/:id/portfolio',
  'GET /games/:id/trades',
  'POST /games/:id/trades',
  'GET /stocks/:symbol',
  'GET /stocks/:symbol/history',
  'GET /stocks/search',
  'GET /watchlists',
  'GET /market/status',
] as const;
const USAGE_REQUESTS = USAGE_USERS * USAGE_ROUTES.length;
const MOVER_LISTS = 4;

class CountingMock extends MockProvider {
  moverLists = 0;

  override async getMarketMovers(kind: MarketMoverKind, limit: number): Promise<DiscoverItem[]> {
    this.moverLists += 1;
    return super.getMarketMovers(kind, limit);
  }
}

/** `CachedProvider`, counting the quotes it hands back: a tick that quoted nothing did no work. */
class CountingProvider extends CachedProvider {
  quoted = 0;

  override async getQuotes(symbols: string[]): Promise<Map<string, StockQuote>> {
    const quotes = await super.getQuotes(symbols);
    this.quoted += quotes.size;
    return quotes;
  }
}

// An hour, not the default minute: otherwise the one tick a minute that finds
// the quote cache expired refetches every symbol, and lands in some rows only.
const config = RuntimeConfig.fromEnvironment({ STOCK_CACHE_TTL_MS: 3_600_000 });
const upstream = new CountingMock();
const bus = new EventBus();
const tracker = new UsageTracker();
const usageSubjects: UsageSubject[] = Array.from({ length: USAGE_USERS }, () => ({
  type: 'user',
  id: crypto.randomUUID(),
}));
const marketStatusProvider = new CachedMarketStatus(new MockMarketStatus(), () =>
  config.get('MARKET_STATUS_CACHE_TTL_MS'),
);
// Kept across ticks, as the worker keeps them.
const sweepRotation = new SweepRotation();
const endedGameCursor = new EndedGameCursor();

let snapshotsRecorded = 0;
bus.on('snapshot.recorded', () => {
  snapshotsRecorded += 1;
});

let db: Db;
let provider: CountingProvider;
let announcer: OrderAnnouncer;
let lifecycle: GameLifecycle;

const pendingOrdersTick = () =>
  runPendingOrdersTick({
    db,
    provider,
    marketStatusProvider,
    announcer,
    lifecycle,
    config,
    sweepRotation,
    endedGameCursor,
  });

// The mock market is in its regular session, when a real tick skips the mover
// lists; `false` here is the tick after the close, the one that captures them.
const discoverTick = () => runDiscoverTick({ db, provider, isSessionOpen: () => false });

function recordUsage(): void {
  for (const subject of usageSubjects) {
    for (const route of USAGE_ROUTES) tracker.recordRequest(subject, route);
  }
}

async function rowsIn(
  table: typeof schema.apiUsageHourly | typeof schema.discoverMarketMovers | typeof schema.gameDiscoverPicks,
): Promise<number> {
  const [row] = await db.select({ n: count() }).from(table);
  return Number(row?.n ?? 0);
}

async function openOrders(): Promise<number> {
  const [row] = await db.select({ n: count() }).from(schema.trades).where(orderIsOpen());
  return Number(row?.n ?? 0);
}

beforeAll(async () => {
  db = await openBenchDb();
  provider = new CountingProvider(db, upstream, config);
  announcer = new OrderAnnouncer({ db, provider, registry: new GameClientRegistry(), bus });
  lifecycle = new GameLifecycle({ db, bus, config, announcer });

  for (let g = 0; g < GAMES; g++) {
    await seedWorld(db, {
      name: `workers-${g + 1}`,
      players: PLAYERS_PER_GAME,
      holdingsPerPlayer: sized(5, 1),
      restingOrders: g === 0 ? RESTING_ORDERS : 0,
    });
  }

  // One of each tick before any is timed: the caches are warm, and what the
  // ticks cannot report themselves is checked against the tables.
  await pendingOrdersTick();
  if ((await openOrders()) !== RESTING_ORDERS) throw new Error('a resting order filled or was cancelled');

  await discoverTick();
  if ((await rowsIn(schema.discoverMarketMovers)) !== MOVER_LISTS) throw new Error('mover lists not stored');
  if ((await rowsIn(schema.gameDiscoverPicks)) !== GAMES) throw new Error('daily picks not stored for every game');

  recordUsage();
  await runUsageRollupTick({ db, tracker, config });
  if ((await rowsIn(schema.apiUsageHourly)) !== USAGE_REQUESTS) throw new Error('usage rows not flushed');
});

afterAll(async () => {
  const stillOpen = await openOrders();
  await announcer.close();
  await bus.drain();
  if (stillOpen !== RESTING_ORDERS) throw new Error(`${RESTING_ORDERS - stillOpen} resting orders left the book mid-run`);
});

describe('workers: one tick', () => {
  bench(
    `pending-orders: ${RESTING_ORDERS} resting limit buys, none triggers`,
    async () => {
      const before = provider.quoted;
      await pendingOrdersTick();
      if (provider.quoted - before !== ORDER_SYMBOLS) {
        throw new Error(`quoted ${provider.quoted - before} of ${ORDER_SYMBOLS} order symbols`);
      }
    },
    benchOptions(),
  );

  // Adds one `portfolio_snapshots` row per seat on every run, so the table grows as the row is timed.
  bench(
    `portfolio-snapshot: ${GAMES} active games x ${PLAYERS_PER_GAME} players`,
    async () => {
      const before = snapshotsRecorded;
      await runPortfolioSnapshotTick({ db, bus });
      if (snapshotsRecorded - before !== SEATS) {
        throw new Error(`recorded ${snapshotsRecorded - before} of ${SEATS} snapshots`);
      }
    },
    benchOptions(),
  );

  // Timed with the tick: counting the requests in memory (one new key each,
  // the widest flush that many requests can make), then the upsert of those
  // rows and the prune. After the first run every upsert is an update, so the table stays the same size.
  bench(
    `usage-rollup: ${USAGE_REQUESTS.toLocaleString('en-US')} requests recorded, then flushed`,
    async () => {
      recordUsage();
      await runUsageRollupTick({ db, tracker, config });
      if (tracker.snapshotView().requests.length !== 0) throw new Error('usage buffer not flushed');
    },
    benchOptions(),
  );

  bench(
    'discover: nothing missing (every tick of a session but the first)',
    async () => {
      const before = { lists: upstream.moverLists, quoted: provider.quoted };
      await discoverTick();
      if (upstream.moverLists !== before.lists || provider.quoted !== before.quoted) {
        throw new Error('a tick with nothing missing went to the provider');
      }
    },
    benchOptions(),
  );

  // A session's first tick happens once a day, so the two deletes that bring
  // that state back are inside the measurement.
  bench(
    `discover: first tick of a session (${MOVER_LISTS} mover lists, picks for ${GAMES} games), after clearing the last one`,
    async () => {
      const before = { lists: upstream.moverLists, quoted: provider.quoted };
      await db.delete(schema.discoverMarketMovers);
      await db.delete(schema.gameDiscoverPicks);
      await discoverTick();
      if (upstream.moverLists - before.lists !== MOVER_LISTS || provider.quoted === before.quoted) {
        throw new Error('the tick did not fetch the mover lists and quote the picks');
      }
    },
    benchOptions(),
  );

  bench('stock-analysis-prune: nothing to prune', () => runAnalysisPruneTick({ db, config }), benchOptions());
});
