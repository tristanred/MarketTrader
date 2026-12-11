import { and, count, eq, gt, gte, inArray, min, ne, type SQL } from 'drizzle-orm';
import type { LimitKey } from '@markettrader/shared';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import { LIMIT_CATALOGUE } from './catalogue.js';
import { toIsoUtc } from './account.js';
import type { ResolvedLimit } from './resolver.js';
import { LimitExceededError } from './errors.js';

/** Anything that can run a select — the app `db` or an open transaction. */
export type Reader = Pick<Db, 'select'>;

/**
 * Formats `d` as `YYYY-MM-DD HH:MM:SS`, the form the timestamp defaults store. SQLite
 * compares textually, so an ISO `T` would skew every window. Postgres's zone-less column
 * matches only while the session `TimeZone` is UTC (docs/deployment.md).
 */
export function toSqlTimestamp(d: Date): string {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

/** What a row count is taken over: the id a caller passes to {@link countOf}. */
export type CountScope = 'userId' | 'ip' | 'gamePlayerId' | 'watchlistId';

/** A concurrent cap counted from rows. `nowIso` decides which games are still running. */
export interface RowsCount<S extends CountScope = CountScope> {
  source: 'rows';
  scope: S;
  count(reader: Reader, id: string, nowIso: string): Promise<number>;
}

/**
 * A rolling-window quota counted from rows. `since` is a {@link toSqlTimestamp}
 * value; `oldest` is the ISO UTC time of the oldest counted row (null when none),
 * which decides `Retry-After`. Both must select the same rows.
 */
export interface WindowCount<S extends CountScope = CountScope> {
  source: 'window';
  scope: S;
  count(reader: Reader, id: string, since: string): Promise<number>;
  oldest(reader: Reader, id: string, since: string): Promise<string | null>;
}

/**
 * A cap per game or per list. `fullest` is the admin figure: the largest `count`
 * over the user's scopes in which enforcement can still refuse (0 when none), in
 * one grouped query built from the same predicate as `count`.
 */
export interface ScopedCount<S extends CountScope = CountScope> {
  source: 'scoped';
  scope: S;
  count(reader: Reader, id: string): Promise<number>;
  fullest(reader: Reader, userId: string, nowIso: string): Promise<number>;
}

/** Counted in process memory, not rows; the admin view reads it through {@link LiveCounts}. */
export interface MemoryCount {
  source: 'memory';
  used(live: LiveCounts, userId: string): number;
}

/** Counted in a store with no read API, so the admin view shows no figure. */
export interface UnreadCount {
  source: 'unread';
}

/** The in-memory counters behind {@link MemoryCount} entries, the same ones enforcement reads. */
export interface LiveCounts {
  /** The `UsageTracker`'s sliding-minute estimate, without recording a hit. */
  apiRequestsThisMinute(userId: string): number;
  /** Live sockets across both registries — `admitConnection` counts the same. */
  sockets(userId: string): number;
}

type KindOf<K extends LimitKey> = (typeof LIMIT_CATALOGUE)[K]['kind'];

/**
 * The count a key must supply, decided by its catalogue kind: a windowed quota
 * cannot be added without `oldest`, so it cannot be added without `Retry-After`.
 */
export type CountFor<K extends LimitKey> =
  KindOf<K> extends 'ip'
    ? WindowCount<'ip'>
    : KindOf<K> extends 'quota'
      ? WindowCount<'userId'>
      : KindOf<K> extends 'concurrent'
        ? RowsCount<'userId'> | ScopedCount | MemoryCount
        : MemoryCount | UnreadCount;

/** Trade statuses that count as open orders — both are re-quoted every tick. */
const OPEN_ORDER_STATUSES = ['working', 'pending'] as const;

const one = async (rows: Promise<{ n: number }[]>): Promise<number> => Number((await rows)[0]?.n ?? 0);
const largest = async (rows: Promise<{ n: number }[]>): Promise<number> =>
  (await rows).reduce((m, row) => Math.max(m, Number(row.n)), 0);
// ISO, because Retry-After parses it and the stored SQLite format would be read as local time.
const oldestIso = async (rows: Promise<{ at: string | null }[]>): Promise<string | null> => {
  const at = (await rows)[0]?.at;
  return at ? toIsoUtc(at) : null;
};

function gamesCreatedBy(userId: string, since: string) {
  const { games } = schema;
  return and(eq(games.createdBy, userId), gte(games.createdAt, since));
}

/** Seats taken in the window, creator seats included. */
function seatsTakenBy(userId: string, since: string) {
  const { gamePlayers } = schema;
  return and(eq(gamePlayers.userId, userId), gte(gamePlayers.joinedAt, since));
}

function openOrdersWhere(scope: SQL | undefined) {
  const { trades } = schema;
  return and(scope, inArray(trades.status, [...OPEN_ORDER_STATUSES]));
}

function registeredFrom(ip: string, since: string) {
  const { users } = schema;
  return and(eq(users.registrationIp, ip), gte(users.createdAt, since));
}

/** Failures never count: a model failure costs the user nothing. */
function chargedAnalysesOf(userId: string, since: string) {
  const { stockAnalyses } = schema;
  return and(
    eq(stockAnalyses.generatedBy, userId),
    eq(stockAnalyses.status, 'ok'),
    gte(stockAnalyses.createdAt, since),
  );
}

/**
 * Games still running. Stored `status` can lag behind the clock (it is recomputed
 * lazily), so a game past its `endDate` is excluded by date as well as by status.
 */
function running(nowIso: string) {
  const { games } = schema;
  return and(ne(games.status, 'ended'), gt(games.endDate, nowIso));
}

/**
 * How every limit key is counted — the one definition that enforcement, its
 * `Retry-After`, and the admin "Limits & usage" figure all read. Adding a
 * `LimitKey` without an entry fails typecheck, as does an entry of the wrong
 * shape for its catalogue kind ({@link CountFor}).
 */
export const LIMIT_COUNTS = {
  apiRequests: {
    source: 'memory',
    // The sliding window weights the previous minute, so the estimate is fractional.
    used: (live, userId) => Math.ceil(live.apiRequestsThisMinute(userId)),
  },
  trades: { source: 'unread' },
  orderCancels: { source: 'unread' },
  codeLookups: { source: 'unread' },
  // The live route's own SlidingWindowCounter; the admin view cannot reach it.
  wsSubscribes: { source: 'unread' },
  gamesCreated: {
    source: 'window',
    scope: 'userId',
    count: (r, userId, since) =>
      one(r.select({ n: count() }).from(schema.games).where(gamesCreatedBy(userId, since))),
    oldest: (r, userId, since) =>
      oldestIso(
        r.select({ at: min(schema.games.createdAt) }).from(schema.games).where(gamesCreatedBy(userId, since)),
      ),
  },
  activeGamesOwned: {
    source: 'rows',
    scope: 'userId',
    count: (r, userId, nowIso) => {
      const { games } = schema;
      return one(
        r.select({ n: count() }).from(games).where(and(eq(games.createdBy, userId), running(nowIso))),
      );
    },
  },
  gamesJoined: {
    source: 'window',
    scope: 'userId',
    count: (r, userId, since) =>
      one(r.select({ n: count() }).from(schema.gamePlayers).where(seatsTakenBy(userId, since))),
    oldest: (r, userId, since) =>
      oldestIso(
        r
          .select({ at: min(schema.gamePlayers.joinedAt) })
          .from(schema.gamePlayers)
          .where(seatsTakenBy(userId, since)),
      ),
  },
  activeGamesJoined: {
    source: 'rows',
    scope: 'userId',
    count: (r, userId, nowIso) => {
      const { games, gamePlayers } = schema;
      return one(
        r
          .select({ n: count() })
          .from(gamePlayers)
          .innerJoin(games, eq(gamePlayers.gameId, games.id))
          .where(and(eq(gamePlayers.userId, userId), running(nowIso))),
      );
    },
  },
  openOrders: {
    source: 'scoped',
    scope: 'gamePlayerId',
    count: (r, gamePlayerId) => {
      const { trades } = schema;
      return one(r.select({ n: count() }).from(trades).where(openOrdersWhere(eq(trades.gamePlayerId, gamePlayerId))));
    },
    // Only running games: an ended game keeps its open rows (nothing settles or
    // cancels them) but refuses every new order before the cap is reached.
    fullest: (r, userId, nowIso) => {
      const { games, gamePlayers, trades } = schema;
      return largest(
        r
          .select({ n: count() })
          .from(trades)
          .innerJoin(gamePlayers, eq(trades.gamePlayerId, gamePlayers.id))
          .innerJoin(games, eq(gamePlayers.gameId, games.id))
          .where(openOrdersWhere(and(eq(gamePlayers.userId, userId), running(nowIso))))
          .groupBy(trades.gamePlayerId),
      );
    },
  },
  watchlists: {
    source: 'rows',
    scope: 'userId',
    count: (r, userId) =>
      one(r.select({ n: count() }).from(schema.watchlists).where(eq(schema.watchlists.userId, userId))),
  },
  watchlistItems: {
    source: 'scoped',
    scope: 'watchlistId',
    count: (r, watchlistId) =>
      one(
        r
          .select({ n: count() })
          .from(schema.watchlistItems)
          .where(eq(schema.watchlistItems.watchlistId, watchlistId)),
      ),
    fullest: (r, userId) => {
      const { watchlists, watchlistItems } = schema;
      return largest(
        r
          .select({ n: count() })
          .from(watchlistItems)
          .innerJoin(watchlists, eq(watchlistItems.watchlistId, watchlists.id))
          .where(eq(watchlists.userId, userId))
          .groupBy(watchlistItems.watchlistId),
      );
    },
  },
  wsConnections: {
    source: 'memory',
    used: (live, userId) => live.sockets(userId),
  },
  registrationsPerIp: {
    source: 'window',
    scope: 'ip',
    count: (r, ip, since) =>
      one(r.select({ n: count() }).from(schema.users).where(registeredFrom(ip, since))),
    oldest: (r, ip, since) =>
      oldestIso(r.select({ at: min(schema.users.createdAt) }).from(schema.users).where(registeredFrom(ip, since))),
  },
  stockAnalyses: {
    source: 'window',
    scope: 'userId',
    count: (r, userId, since) =>
      one(r.select({ n: count() }).from(schema.stockAnalyses).where(chargedAnalysesOf(userId, since))),
    oldest: (r, userId, since) =>
      oldestIso(
        r
          .select({ at: min(schema.stockAnalyses.createdAt) })
          .from(schema.stockAnalyses)
          .where(chargedAnalysesOf(userId, since)),
      ),
  },
} as const satisfies { [K in LimitKey]: CountFor<K> };

type Counts = typeof LIMIT_COUNTS;

/** Keys counted from rows, which {@link countOf} reads with a database or transaction handle. */
export type RowKey = {
  [K in LimitKey]: Counts[K] extends { source: 'rows' | 'window' | 'scoped' } ? K : never;
}[LimitKey];

/** The id a row key is counted for, named after its scope: `{ userId }`, `{ ip }`, `{ gamePlayerId }` or `{ watchlistId }`. */
export type ScopeIds<K extends RowKey> = { readonly [S in Counts[K]['scope']]: string };

type RowCountEntry = RowsCount | WindowCount | ScopedCount;
type CountEntry = RowCountEntry | MemoryCount | UnreadCount;

/** Start of `key`'s rolling window, as a value comparable with stored timestamps. */
function windowStart(key: LimitKey, now: number): string {
  const windowMs = LIMIT_CATALOGUE[key].windowMs;
  if (windowMs == null) throw new Error(`limit ${key} has no window`);
  return toSqlTimestamp(new Date(now - windowMs));
}

function countIn(entry: RowCountEntry, key: LimitKey, reader: Reader, id: string, now: number): Promise<number> {
  switch (entry.source) {
    case 'window':
      return entry.count(reader, id, windowStart(key, now));
    case 'rows':
      return entry.count(reader, id, new Date(now).toISOString());
    case 'scoped':
      return entry.count(reader, id);
  }
}

function idIn(entry: RowCountEntry, ids: Readonly<Partial<Record<CountScope, string>>>): string {
  const id = ids[entry.scope];
  if (id === undefined) throw new Error(`counting needs a ${entry.scope}`);
  return id;
}

/**
 * How many of `key` the scope holds at `now` — the number enforcement compares
 * with the resolved max. `reader` may be the app `db` or an open transaction.
 */
export function countOf<K extends RowKey>(
  key: K,
  reader: Reader,
  ids: ScopeIds<K>,
  now: number = Date.now(),
): Promise<number> {
  const entry: RowCountEntry = LIMIT_COUNTS[key];
  return countIn(entry, key, reader, idIn(entry, ids), now);
}

/**
 * ISO UTC time of the oldest row {@link countOf} counted for `key`, which decides
 * when the window admits one more; null when none was counted or `key` has no window.
 */
export async function oldestCounted<K extends RowKey>(
  key: K,
  reader: Reader,
  ids: ScopeIds<K>,
  now: number = Date.now(),
): Promise<string | null> {
  const entry: RowCountEntry = LIMIT_COUNTS[key];
  if (entry.source !== 'window') return null;
  return entry.oldest(reader, idIn(entry, ids), windowStart(key, now));
}

/** The account an admin is looking at: the subject of every per-user key, and the address of the per-IP one. */
export interface UsageTarget {
  userId: string;
  registrationIp: string | null;
}

/**
 * The admin "Limits & usage" figure for `key`: the count enforcement reads, taken
 * for `target`. A per-scope key reports its fullest scope; a key counted in a
 * store with no read API reports null, as does the per-IP key for an account with
 * no recorded registration address.
 */
export async function usedBy(
  key: LimitKey,
  reader: Reader,
  live: LiveCounts,
  target: UsageTarget,
  now: number = Date.now(),
): Promise<number | null> {
  const entry: CountEntry = LIMIT_COUNTS[key];
  switch (entry.source) {
    case 'unread':
      return null;
    case 'memory':
      return entry.used(live, target.userId);
    case 'scoped':
      return entry.fullest(reader, target.userId, new Date(now).toISOString());
    case 'rows':
    case 'window': {
      const id = entry.scope === 'ip' ? target.registrationIp : target.userId;
      return id === null ? null : countIn(entry, key, reader, id, now);
    }
  }
}

/**
 * Throws {@link LimitExceededError} when adding `rowsToInsert` open orders
 * would pass `limit.max`. A bracket inserts three rows, so the check is on the
 * total after insert rather than the usual `count >= max`. Call it inside the
 * transaction that inserts, so SQLite's single writer makes it exact.
 */
export async function assertOpenOrderCapacity(
  db: Reader,
  gamePlayerId: string,
  rowsToInsert: number,
  limit: ResolvedLimit | undefined,
): Promise<void> {
  if (!limit || limit.max === null) return;
  const open = await countOf('openOrders', db, { gamePlayerId });
  if (open + rowsToInsert > limit.max) {
    throw new LimitExceededError({ ...limit, max: limit.max });
  }
}
