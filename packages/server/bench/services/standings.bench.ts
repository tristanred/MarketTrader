import { eq } from 'drizzle-orm';
import type { LeaderboardHistoryRange } from '@markettrader/shared';
import { beforeAll, describe } from 'vitest';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { schema, type Db } from '../../src/db/index.js';
import { CachedProvider } from '../../src/providers/index.js';
import { MockProvider } from '../../src/providers/mock.js';
import { computeLeaderboard } from '../../src/services/leaderboard.js';
import { getLeaderboardHistory } from '../../src/services/leaderboard-history.js';
import { listPendingTrades, reservePendingTrade } from '../../src/services/pending-trade.js';
import { loadPlayerPortfolio } from '../../src/services/portfolio.js';
import { recordSnapshot } from '../../src/services/portfolio-snapshot.js';
import { listWorkingOrders } from '../../src/services/working-order.js';
import { openBenchDb } from '../helpers/db.js';
import { bench } from '../helpers/bench.js';
import { benchOptions, sized } from '../helpers/options.js';
import { SEED_SYMBOLS, seedPriceOf, seedWorld } from '../helpers/seed.js';

// What a player looks at, at the service level: the board, their own
// portfolio, the history chart and their open orders. Each size is a game of
// its own in the one database.

const BOARD_SIZES = sized([10, 50, 200], [2, 3, 4]);
const BOARD_HOLDINGS = sized(10, 2);
const SNAPSHOT_BOARD = sized(50, 3);
const PORTFOLIO_SIZES = sized([5, 30], [1, 2]);
const HISTORY_PLAYERS = sized(50, 2);
const HISTORY_SNAPSHOTS = sized(500, 4);
// The route's default: a longer series is downsampled to it.
const HISTORY_MAX_POINTS = 240;
const OPEN_ORDERS = sized(20, 3);

interface Seat {
  gamePlayerId: string;
  cashBalance: number;
}

let db: Db;
let provider: CachedProvider;
const boards = new Map<number, string>();
const portfolios = new Map<number, Seat>();
let historyGameId: string;
let workingSeat: string;
let pendingSeat: string;

function seeded<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`${what} was not seeded`);
  return value;
}

async function soleSeat(
  name: string,
  spec: { holdingsPerPlayer?: number; restingOrders?: number },
): Promise<Seat> {
  const world = await seedWorld(db, { name, players: 1, ...spec });
  const { gamePlayerId } = seeded(world.players[0], `${name}'s player`);
  const [row] = await db
    .select({ cashBalance: schema.gamePlayers.cashBalance })
    .from(schema.gamePlayers)
    .where(eq(schema.gamePlayers.id, gamePlayerId))
    .limit(1);
  return { gamePlayerId, cashBalance: Number(seeded(row, `${name}'s seat`).cashBalance) };
}

async function history(range: LeaderboardHistoryRange): Promise<void> {
  const { series } = await getLeaderboardHistory(db, historyGameId, { range, maxPoints: HISTORY_MAX_POINTS });
  if (series.length !== HISTORY_PLAYERS || !series[0]?.points.length) {
    throw new Error(`history (${range}) is missing players or points`);
  }
}

beforeAll(async () => {
  db = await openBenchDb();
  provider = new CachedProvider(db, new MockProvider(), RuntimeConfig.fromEnvironment());

  for (const players of BOARD_SIZES) {
    const world = await seedWorld(db, { name: `board-${players}`, players, holdingsPerPlayer: BOARD_HOLDINGS });
    boards.set(players, world.gameId);
  }
  for (const holdings of PORTFOLIO_SIZES) {
    portfolios.set(holdings, await soleSeat(`portfolio-${holdings}`, { holdingsPerPlayer: holdings }));
  }
  const historyGame = await seedWorld(db, { name: 'history', players: HISTORY_PLAYERS, snapshots: HISTORY_SNAPSHOTS });
  historyGameId = historyGame.gameId;

  workingSeat = (await soleSeat('orders-working', { restingOrders: OPEN_ORDERS })).gamePlayerId;
  pendingSeat = (await soleSeat('orders-pending', {})).gamePlayerId;
  for (let o = 0; o < OPEN_ORDERS; o++) {
    const symbol = SEED_SYMBOLS[o % SEED_SYMBOLS.length] ?? 'AAPL';
    await reservePendingTrade(db, {
      gamePlayerId: pendingSeat,
      symbol,
      direction: 'buy',
      quantity: 1,
      reservedPrice: seedPriceOf(symbol),
    });
  }

  // Seeding the larger games can outlast the quote cache's lifetime; start the
  // rows from fresh quotes so they time the cached path a running server is on.
  await provider.getQuotes([...SEED_SYMBOLS]);
});

describe('leaderboard', () => {
  for (const players of BOARD_SIZES) {
    bench(
      `computeLeaderboard: ${players} players x ${BOARD_HOLDINGS} holdings`,
      async () => {
        const entries = await computeLeaderboard(db, seeded(boards.get(players), 'board'));
        if (entries.length !== players) throw new Error(`leaderboard has ${entries.length} entries, expected ${players}`);
      },
      benchOptions(),
    );
  }
});

describe('portfolio', () => {
  for (const holdings of PORTFOLIO_SIZES) {
    bench(
      `loadPlayerPortfolio: ${holdings} holdings`,
      async () => {
        const seat = seeded(portfolios.get(holdings), 'portfolio');
        const portfolio = await loadPlayerPortfolio(db, provider, seat.gamePlayerId, seat.cashBalance);
        if (portfolio.holdings.length !== holdings || portfolio.holdings.some((h) => h.priceStatus === 'unavailable')) {
          throw new Error(`portfolio is missing holdings or quotes (${portfolio.holdings.length} of ${holdings})`);
        }
      },
      benchOptions(),
    );
  }
});

describe('leaderboard history', () => {
  const size = `${HISTORY_PLAYERS} players x ${HISTORY_SNAPSHOTS} snapshots`;

  bench(`getLeaderboardHistory: all, ${size}`, () => history('all'), benchOptions());
  bench(`getLeaderboardHistory: 1d, ${size}`, () => history('1d'), benchOptions());
});

describe('open orders', () => {
  bench(
    `listWorkingOrders: ${OPEN_ORDERS} working orders`,
    async () => {
      const orders = await listWorkingOrders(db, workingSeat);
      if (orders.length !== OPEN_ORDERS) throw new Error(`listed ${orders.length} working orders, expected ${OPEN_ORDERS}`);
    },
    benchOptions(),
  );

  bench(
    `listPendingTrades: ${OPEN_ORDERS} pending orders`,
    async () => {
      const orders = await listPendingTrades(db, pendingSeat);
      if (orders.length !== OPEN_ORDERS) throw new Error(`listed ${orders.length} pending orders, expected ${OPEN_ORDERS}`);
    },
    benchOptions(),
  );
});

// Last, because it writes: every iteration adds a `portfolio_snapshots` row per player.
describe('snapshot', () => {
  bench(
    `recordSnapshot: ${SNAPSHOT_BOARD} players x ${BOARD_HOLDINGS} holdings`,
    async () => {
      const entries = await recordSnapshot(db, seeded(boards.get(SNAPSHOT_BOARD), 'snapshot board'));
      if (entries.length !== SNAPSHOT_BOARD) throw new Error(`snapshot covered ${entries.length} players, expected ${SNAPSHOT_BOARD}`);
    },
    benchOptions(),
  );
});
