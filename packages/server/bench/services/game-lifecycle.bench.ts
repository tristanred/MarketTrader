import { hash } from '@node-rs/argon2';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { beforeAll, describe } from 'vitest';
import { achievements as achievementDefinitions } from '../../src/achievements/definitions/index.js';
import { AchievementEngine } from '../../src/achievements/engine.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { schema, type Db } from '../../src/db/index.js';
import { EventBus } from '../../src/events/bus.js';
import { CachedProvider } from '../../src/providers/index.js';
import { MockProvider } from '../../src/providers/mock.js';
import { getAchievementsForGame, getProgressForPlayer } from '../../src/services/achievement.js';
import { getDiscoverForGame, MARKET_MOVER_KINDS, refreshGamePicks, refreshMarketMovers } from '../../src/services/discover.js';
import { GameLifecycle, type GameRecord } from '../../src/services/game-lifecycle.js';
import { cancelOpenOrdersInEndedGames, EndedGameCursor } from '../../src/services/order-lifecycle.js';
import { SystemSettingsService } from '../../src/services/system-settings.js';
import { executeTrade } from '../../src/services/trade.js';
import { GameClientRegistry } from '../../src/ws/registry.js';
import { openBenchDb } from '../helpers/db.js';
import { bench } from '../helpers/bench.js';
import { benchOptions, sized } from '../helpers/options.js';
import { SEED_PASSWORD, seedPriceOf, seedWorld, type World } from '../helpers/seed.js';

// A game's status, a new seat, and the per-game reads beside the board. Every
// game here is active and stays active: a transition runs once per game, so the
// steady state every request and every pending-orders tick pays is what is timed.

const PLAYERS = sized(10, 2);
const OPEN_ORDERS = sized(100, 4);
const ACTIVE_GAMES = sized(50, 3);
// `join` seats a different user every time, so it runs a fixed number of
// iterations over users created for it instead of running for a fixed time.
const JOINS = sized(500, 1);
const JOIN_WARMUPS = sized(20, 0);
const DISCOVER_SECTIONS = MARKET_MOVER_KINDS.length + 1;

let db: Db;
let lifecycle: GameLifecycle;
let engine: AchievementEngine;
let game: World;
let gameRecord: GameRecord;
let activeGames: GameRecord[];
let joinGameId: string;
let joiners: string[];
let nextJoiner = 0;
let gamePlayerId: string;
const endedGameCursor = new EndedGameCursor();

async function readRecords(gameIds: string[]): Promise<GameRecord[]> {
  const { games } = schema;
  const rows = await db
    .select({ id: games.id, startDate: games.startDate, endDate: games.endDate, status: games.status })
    .from(games)
    .where(inArray(games.id, gameIds));
  if (rows.length !== gameIds.length || rows.some((row) => row.status !== 'active')) {
    throw new Error('a seeded game is missing or not active');
  }
  return rows;
}

/**
 * One buy per player, each handed to the achievement engine as the
 * `trade.executed` the announcer emits after a fill, so the achievement reads
 * have progress and unlocks to return (`seedWorld` trades below the bus). One
 * event at a time, with no transaction open: the engine writes outside any,
 * and on SQLite a write that meets an open transaction fails at once.
 */
async function unlockAchievements(): Promise<void> {
  const bus = new EventBus();
  engine = new AchievementEngine(db, bus, new GameClientRegistry(), new SystemSettingsService(db), achievementDefinitions);
  engine.start();
  for (const player of game.players) {
    const { trade } = await executeTrade(db, {
      gamePlayerId: player.gamePlayerId,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 1,
      price: seedPriceOf('AAPL'),
    });
    await bus.emit({
      type: 'trade.executed',
      gameId: game.gameId,
      gamePlayerId: trade.gamePlayerId,
      symbol: trade.symbol,
      direction: trade.direction,
      quantity: trade.quantity,
      price: trade.price,
      tradeId: trade.id,
      executedAt: trade.executedAt,
      origin: 'player',
    });
    await bus.drain();
  }
  engine.stop();

  // The engine logs a failed handler and carries on, so the rows are the only evidence.
  const { achievementProgress } = schema;
  const unlocked = await db
    .select({ gamePlayerId: achievementProgress.gamePlayerId })
    .from(achievementProgress)
    .where(and(eq(achievementProgress.gameId, game.gameId), isNotNull(achievementProgress.unlockedAt)));
  if (new Set(unlocked.map((row) => row.gamePlayerId)).size !== PLAYERS) {
    throw new Error('not every seeded player unlocked an achievement');
  }
}

/** Daily picks and the four mover lists, as the discover worker stores them outside market hours. */
async function storeDiscover(provider: CachedProvider): Promise<void> {
  const failures: string[] = [];
  const onError = (err: unknown, context: string): void => {
    const cause = err instanceof Error ? (err.cause ?? err) : err;
    failures.push(`${context}: ${String(cause)}`);
  };
  await refreshGamePicks(db, provider, new Date(), onError);
  await refreshMarketMovers(db, provider, new Date(), onError, () => false);
  const stored = await getDiscoverForGame(db, game.gameId);
  if (failures.length > 0 || stored?.sections.length !== DISCOVER_SECTIONS) {
    const sections = stored?.sections.map((section) => section.kind).join(', ') ?? 'none';
    throw new Error(`discover not stored (sections: ${sections}): ${failures.join('; ')}`);
  }
}

beforeAll(async () => {
  db = await openBenchDb();
  const config = RuntimeConfig.fromEnvironment({ GAME_MAX_PLAYERS: JOINS + JOIN_WARMUPS + 1 });
  const provider = new CachedProvider(db, new MockProvider(), config);
  lifecycle = new GameLifecycle({ db, bus: new EventBus(), config });

  game = await seedWorld(db, {
    name: 'lifecycle',
    players: PLAYERS,
    holdingsPerPlayer: sized(5, 1),
    restingOrders: OPEN_ORDERS,
    achievementsEnabled: true,
  });
  const [player] = game.players;
  if (!player) throw new Error('no seeded player');
  gamePlayerId = player.gamePlayerId;
  const [record] = await readRecords([game.gameId]);
  if (!record) throw new Error('the seeded game has no row');
  gameRecord = record;

  const others: string[] = [];
  for (let g = 0; g < ACTIVE_GAMES; g++) {
    others.push((await seedWorld(db, { name: `lifecycle-game-${g}`, players: 1 })).gameId);
  }
  activeGames = await readRecords(others);

  joinGameId = (await seedWorld(db, { name: 'lifecycle-join', players: 1 })).gameId;
  const passwordHash = await hash(SEED_PASSWORD);
  const users = Array.from({ length: JOINS + JOIN_WARMUPS }, (_, i) => ({
    id: crypto.randomUUID(),
    username: `lifecycle-joiner-${String(i + 1).padStart(4, '0')}`,
    passwordHash,
  }));
  for (let i = 0; i < users.length; i += 100) await db.insert(schema.users).values(users.slice(i, i + 100));
  joiners = users.map((user) => user.id);

  await unlockAchievements();
  await storeDiscover(provider);
});

describe('game status', () => {
  bench(
    'recomputeStatus: active game, no transition',
    async () => {
      if ((await lifecycle.recomputeStatus(gameRecord)) !== 'active') throw new Error('the game left active');
    },
    benchOptions(),
  );

  bench(
    `recomputeStatuses: ${ACTIVE_GAMES} active games, no transition`,
    async () => {
      const statuses = await lifecycle.recomputeStatuses(activeGames);
      if (statuses.size !== ACTIVE_GAMES) throw new Error(`${statuses.size} statuses, expected ${ACTIVE_GAMES}`);
    },
    benchOptions(),
  );

  bench(
    'sweepStatuses: no game due',
    async () => {
      const due = await lifecycle.sweepStatuses();
      if (due !== 0) throw new Error(`${due} games were due, expected none`);
    },
    benchOptions(),
  );

  bench(
    `cancelOpenOrdersInEndedGames: no ended game, ${OPEN_ORDERS} orders open in an active one`,
    async () => {
      const { cancelled, failures } = await cancelOpenOrdersInEndedGames(db, undefined, endedGameCursor);
      if (cancelled.length !== 0 || failures.length !== 0) throw new Error('an order was cancelled, expected none');
    },
    benchOptions(),
  );
});

describe('game reads', () => {
  bench(
    'getDiscoverForGame: picks and 4 mover lists',
    async () => {
      const discover = await getDiscoverForGame(db, game.gameId);
      if (discover?.sections.length !== DISCOVER_SECTIONS) throw new Error('the discover list is incomplete');
    },
    benchOptions(),
  );

  bench(
    `getAchievementsForGame: ${PLAYERS} players`,
    async () => {
      const view = await getAchievementsForGame(db, engine, game.gameId);
      if (view.definitions.length === 0 || Object.keys(view.progress).length !== PLAYERS) {
        throw new Error('the game has no unlocked achievements to read');
      }
    },
    benchOptions(),
  );

  bench(
    'getProgressForPlayer: own catalogue, locked rows included',
    async () => {
      const view = await getProgressForPlayer(db, engine, game.gameId, gamePlayerId, true);
      if (!view.progress[gamePlayerId]?.length) throw new Error('the player has no achievement progress to read');
    },
    benchOptions(),
  );
});

// Last, because it writes: the game gains a seat per iteration, and `join`
// counts the game's seats before it adds one.
describe('joining', () => {
  bench(
    `join: public game, new seat (${JOINS} joins)`,
    async () => {
      const userId = joiners[nextJoiner++];
      if (userId === undefined) throw new Error('ran out of users to seat');
      const joined = await lifecycle.join(joinGameId, userId, { admit: async () => {} });
      if (joined.kind !== 'joined') throw new Error(`not seated: ${joined.kind}`);
    },
    benchOptions({ time: 0, iterations: JOINS, warmupTime: 0, warmupIterations: JOIN_WARMUPS }),
  );
});
