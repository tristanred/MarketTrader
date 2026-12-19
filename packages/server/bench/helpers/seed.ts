import { hash } from '@node-rs/argon2';
import { and, eq } from 'drizzle-orm';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { schema, type Db } from '../../src/db/index.js';
import { EventBus } from '../../src/events/bus.js';
import { CachedProvider } from '../../src/providers/index.js';
import { MOCK_PRICE_MAP, MockProvider } from '../../src/providers/mock.js';
import { GameLifecycle } from '../../src/services/game-lifecycle.js';
import { recordSnapshot } from '../../src/services/portfolio-snapshot.js';
import { executeTrade } from '../../src/services/trade.js';
import { placeWorkingOrder } from '../../src/services/working-order.js';

/** Password of every seeded account. */
export const SEED_PASSWORD = 'bench-password-123';

const DAY_MS = 86_400_000;
const SNAPSHOT_STEP_MS = 5 * 60_000;
const INSERT_CHUNK = 100;

/** Tickers a seeded world trades: the mock provider's priced ones, then $100 fillers. */
export const SEED_SYMBOLS: readonly string[] = [
  ...Object.keys(MOCK_PRICE_MAP),
  ...Array.from({ length: 53 }, (_, i) => `BN${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`),
];

/** The mock provider's price for `symbol`. */
export function seedPriceOf(symbol: string): number {
  return MOCK_PRICE_MAP[symbol] ?? 100;
}

/** How big a seeded game is. Everything not given is zero. */
export interface WorldSpec {
  /** Prefix of the game's name and its usernames; must be unique within one database. */
  name: string;
  /** Seats in the game, creator included. */
  players: number;
  /** Distinct symbols each player holds. At most {@link SEED_SYMBOLS}`.length`. */
  holdingsPerPlayer?: number;
  /** Executed trades per player on top of the buys that open the holdings. */
  extraTradesPerPlayer?: number;
  /** Resting limit buys far below the market, spread over the players. */
  restingOrders?: number;
  /** Backdated leaderboard snapshots per player, five minutes apart. */
  snapshots?: number;
  /** Defaults to an amount no benchmark can spend. */
  startingBalance?: number;
  achievementsEnabled?: boolean;
}

/** One seat in a seeded game. */
export interface SeededPlayer {
  userId: string;
  username: string;
  gamePlayerId: string;
}

/** What {@link seedWorld} created. */
export interface World {
  gameId: string;
  players: SeededPlayer[];
  /** The symbols the players hold, in the order they were dealt. */
  symbols: string[];
  password: string;
}

/** Small deterministic PRNG, so two runs seed the same data. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function insertInChunks<T>(rows: T[], insert: (chunk: T[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) await insert(rows.slice(i, i + INSERT_CHUNK));
}

/**
 * Creates one active game with `spec.players` seats and the holdings, trades,
 * resting orders and snapshot history the spec asks for. Seats, cash and shares
 * go through the services that own them; only users and backdated snapshots are
 * inserted directly, as `tools/seed-game-history` does.
 */
export async function seedWorld(db: Db, spec: WorldSpec): Promise<World> {
  const random = mulberry32(spec.players * 7919 + spec.name.length);
  const config = RuntimeConfig.fromEnvironment({ GAME_MAX_PLAYERS: Math.max(spec.players, 1) });
  const lifecycle = new GameLifecycle({ db, bus: new EventBus(), config });

  const passwordHash = await hash(SEED_PASSWORD);
  const userRows = Array.from({ length: spec.players }, (_, i) => ({
    id: crypto.randomUUID(),
    username: `${spec.name}-${String(i + 1).padStart(4, '0')}`,
    passwordHash,
  }));
  await insertInChunks(userRows, (chunk) => db.insert(schema.users).values(chunk));

  const now = Date.now();
  const creator = userRows[0];
  if (!creator) throw new Error('seedWorld: a world needs at least one player');
  const created = await lifecycle.create(
    {
      name: `${spec.name} game`,
      startDate: new Date(now - 7 * DAY_MS).toISOString(),
      endDate: new Date(now + 30 * DAY_MS).toISOString(),
      startingBalance: spec.startingBalance ?? 1_000_000_000,
      allowShortSelling: false,
      allowLimitOrders: true,
      allowStopOrders: true,
      allowBracketOrders: true,
      allowGTC: true,
      achievementsEnabled: spec.achievementsEnabled ?? false,
      visibility: 'public',
    },
    creator.id,
  );
  if (created.kind !== 'created') throw new Error(`seedWorld: game not created (${created.kind})`);
  const gameId = created.game.id;
  if (created.status !== 'active') throw new Error(`seedWorld: game is ${created.status}, expected active`);

  const [creatorSeat] = await db
    .select({ id: schema.gamePlayers.id })
    .from(schema.gamePlayers)
    .where(and(eq(schema.gamePlayers.gameId, gameId), eq(schema.gamePlayers.userId, creator.id)))
    .limit(1);
  if (!creatorSeat) throw new Error('seedWorld: creator has no seat');

  const players: SeededPlayer[] = [{ userId: creator.id, username: creator.username, gamePlayerId: creatorSeat.id }];
  for (const user of userRows.slice(1)) {
    const joined = await lifecycle.join(gameId, user.id, { admit: async () => {} });
    if (joined.kind !== 'joined') throw new Error(`seedWorld: ${user.username} not seated (${joined.kind})`);
    players.push({ userId: user.id, username: user.username, gamePlayerId: joined.player.id });
  }

  const holdingsPerPlayer = spec.holdingsPerPlayer ?? 0;
  if (holdingsPerPlayer > SEED_SYMBOLS.length) throw new Error('seedWorld: more holdings than symbols');
  const symbols = SEED_SYMBOLS.slice(0, Math.max(holdingsPerPlayer, 1));

  // The leaderboard values holdings from the price cache; without these rows it
  // would fall back to average cost and skip the join it normally does.
  await new CachedProvider(db, new MockProvider(), config).getQuotes([...SEED_SYMBOLS]);

  for (const [p, player] of players.entries()) {
    const held = Array.from({ length: holdingsPerPlayer }, (_, h) => symbols[(p + h) % symbols.length] ?? 'AAPL');
    for (const symbol of held) {
      await executeTrade(db, {
        gamePlayerId: player.gamePlayerId,
        symbol,
        direction: 'buy',
        quantity: 100 + Math.floor(random() * 100),
        price: seedPriceOf(symbol),
      });
    }
    for (let t = 0; t < (spec.extraTradesPerPlayer ?? 0) && held.length > 0; t++) {
      const symbol = held[t % held.length] ?? 'AAPL';
      // Never sells more than the opening buy left, so a holding never closes.
      await executeTrade(db, {
        gamePlayerId: player.gamePlayerId,
        symbol,
        direction: t % 2 === 0 ? 'buy' : 'sell',
        quantity: 1 + Math.floor(random() * 3),
        price: seedPriceOf(symbol) * (0.98 + random() * 0.04),
      });
    }
  }

  for (let o = 0; o < (spec.restingOrders ?? 0); o++) {
    const player = players[o % players.length];
    const symbol = SEED_SYMBOLS[o % SEED_SYMBOLS.length] ?? 'AAPL';
    if (!player) break;
    await placeWorkingOrder(db, {
      gamePlayerId: player.gamePlayerId,
      symbol,
      direction: 'buy',
      quantity: 1,
      orderType: 'limit',
      timeInForce: 'gtc',
      limitPrice: Math.round(seedPriceOf(symbol) * 50) / 100,
    });
  }

  const snapshots = spec.snapshots ?? 0;
  if (snapshots > 0) {
    const values = players.map(() => 1_000_000 + random() * 50_000);
    const rows: (typeof schema.portfolioSnapshots.$inferInsert)[] = [];
    for (let s = snapshots; s >= 1; s--) {
      const capturedAt = new Date(now - s * SNAPSHOT_STEP_MS).toISOString();
      for (let p = 0; p < values.length; p++) values[p] = (values[p] ?? 0) * (0.995 + random() * 0.01);
      const order = values.map((v, p) => ({ v, p })).sort((a, b) => b.v - a.v);
      for (const [rank, { v, p }] of order.entries()) {
        const player = players[p];
        if (player) rows.push({ gameId, gamePlayerId: player.gamePlayerId, capturedAt, totalValue: v, rank: rank + 1 });
      }
    }
    await insertInChunks(rows, (chunk) => db.insert(schema.portfolioSnapshots).values(chunk));
    await recordSnapshot(db, gameId);
  }

  return { gameId, players, symbols: [...symbols], password: SEED_PASSWORD };
}
