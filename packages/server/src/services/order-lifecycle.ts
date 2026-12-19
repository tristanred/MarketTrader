import { and, asc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { OrderType, StockQuote, Trade, TradeDirection } from '@markettrader/shared';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import type { StockProvider } from '../providers/index.js';
import { TradeError } from '../providers/index.js';
import type { HoldingsTx } from './holdings.js';
import { releaseOrderHold } from './order-reservation.js';
import { orderIsOpen, type OpenOrderStatus } from './open-order.js';
import { fillOpenOrder, type ExecuteTradeResult, type OpenOrderFillResult } from './trade.js';
import type { FillOptions } from './trading-hours.js';

/** Most single-symbol quote requests in flight when the provider has no batch path. */
const MAX_CONCURRENT_QUOTES = 8;

/**
 * Which symbols a capped sweep quotes: the next `max` after the last one it
 * took, in sorted order, wrapping around. Keyed by symbol rather than by
 * position, so every symbol is reached within ceil(n / max) sweeps however
 * the set changes in between. The worker keeps one across ticks.
 */
export class SweepRotation {
  private after: string | null = null;

  /** The symbols to quote this sweep, all of them when they fit under `max`. */
  take(symbols: string[], max: number): string[] {
    if (symbols.length <= max) return symbols;
    const sorted = [...symbols].sort();
    const after = this.after;
    const start = after === null ? 0 : Math.max(0, sorted.findIndex((s) => s > after));
    const taken = [...sorted.slice(start), ...sorted.slice(0, start)].slice(0, max);
    this.after = taken[taken.length - 1] ?? null;
    return taken;
  }
}

/** Bounds a sweep's quote fan-out; see {@link sweepOpenOrders}. */
export interface SweepFanOut {
  /** Most distinct symbols one sweep quotes. */
  maxSymbols: number;
  /** Carries the position between sweeps, so the symbols past the cap are reached later. */
  rotation: SweepRotation;
}

type TradeRow = typeof schema.trades.$inferSelect;

/** No open order matched, or it was filled or cancelled before this call could claim it. */
export class OpenOrderNotFoundError extends Error {
  constructor() {
    super('Open order not found');
    this.name = 'OpenOrderNotFoundError';
  }
}

/** Input for {@link cancelOpenOrder}. */
export interface CancelOpenOrderInput {
  /** The order must belong to this game player. */
  gamePlayerId: string;
  tradeId: string;
  /** Stored as `trades.cancel_reason`, e.g. `USER_CANCELLED`, `TIF_EXPIRED`, `admin_cancel`. */
  reason: string;
}

/**
 * Cancels one open order and gives back what it holds: a buy's reserved cash,
 * a sell's reserved shares (bracket take-profit/stop-loss legs hold neither).
 * Cancelling a bracket entry cancels its legs too (`PARENT_CANCELLED`). One
 * transaction — a savepoint inside the caller's, given one — and the flip is
 * guarded on the row still being open.
 *
 * @returns every cancelled id, the order's first.
 * @throws {OpenOrderNotFoundError} when no matching open order exists or a fill or cancel won the race.
 * @throws {HoldingInvariantError} when a sell's shares are not reserved on its holding.
 * @throws {CashHoldInvariantError} when a reserving buy records no reserved cash.
 */
export async function cancelOpenOrder(
  db: Db | HoldingsTx,
  input: CancelOpenOrderInput,
): Promise<{ cancelledIds: string[] }> {
  const { trades } = schema;
  const { gamePlayerId, tradeId, reason } = input;

  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(trades)
      .where(
        and(eq(trades.id, tradeId), eq(trades.gamePlayerId, gamePlayerId), orderIsOpen()),
      )
      .limit(1);
    if (!row) throw new OpenOrderNotFoundError();

    await releaseOrderHold(tx, row, () => new OpenOrderNotFoundError());
    const now = new Date().toISOString();
    const flipped = await tx
      .update(trades)
      .set({ status: 'cancelled', cancelledAt: now, cancelReason: reason })
      .where(and(eq(trades.id, tradeId), orderIsOpen()))
      .returning({ id: trades.id });
    if (flipped.length === 0) throw new OpenOrderNotFoundError();

    const cancelledIds = [tradeId];
    if (row.bracketRole === 'entry') {
      const legs = await tx
        .update(trades)
        .set({ status: 'cancelled', cancelledAt: now, cancelReason: 'PARENT_CANCELLED' })
        .where(and(eq(trades.parentTradeId, tradeId), orderIsOpen()))
        .returning({ id: trades.id });
      cancelledIds.push(...legs.map((l) => l.id));
    }
    return { cancelledIds };
  });
}

/** One order a cancel took out of the book, with the reason stored on its row. */
export interface CancelledOrder {
  tradeId: string;
  gamePlayerId: string;
  reason: string;
}

/**
 * What {@link cancelOpenOrder} cancelled, as one record per order: the order
 * itself with `input.reason`, any bracket legs with `PARENT_CANCELLED`.
 */
export function cancelledOrders(input: CancelOpenOrderInput, cancelledIds: readonly string[]): CancelledOrder[] {
  return cancelledIds.map((tradeId) => ({
    tradeId,
    gamePlayerId: input.gamePlayerId,
    reason: tradeId === input.tradeId ? input.reason : 'PARENT_CANCELLED',
  }));
}

/** The bracket legs a fill cancelled ({@link OpenOrderFillResult.cancelledSiblingIds}), one record each. */
export function siblingsCancelledBy(fill: OpenOrderFillResult, gamePlayerId: string): CancelledOrder[] {
  return fill.cancelledSiblingIds.map((tradeId) => ({ tradeId, gamePlayerId, reason: 'OCO_SIBLING_FILLED' }));
}

/**
 * Cancels every open order in a game with `reason`. An order filled or
 * cancelled since the list was read is skipped; one that cannot be cancelled
 * is returned in `failures` and does not stop the others.
 *
 * @returns how many cancels succeeded (`cancelled`) out of the open orders read
 *   (`considered`), and every order cancelled, bracket legs included (`orders`).
 */
export async function cancelOpenOrdersInGame(
  db: Db,
  gameId: string,
  reason: string,
): Promise<{
  cancelled: number;
  considered: number;
  orders: CancelledOrder[];
  failures: Array<{ tradeId: string; error: unknown }>;
}> {
  const { gamePlayers, trades } = schema;
  const open = await db
    .select({ id: trades.id, gamePlayerId: trades.gamePlayerId })
    .from(trades)
    .innerJoin(gamePlayers, eq(trades.gamePlayerId, gamePlayers.id))
    .where(and(eq(gamePlayers.gameId, gameId), orderIsOpen()));

  let cancelled = 0;
  const orders: CancelledOrder[] = [];
  const failures: Array<{ tradeId: string; error: unknown }> = [];
  for (const row of open) {
    const input = { gamePlayerId: row.gamePlayerId, tradeId: row.id, reason };
    try {
      const result = await cancelOpenOrder(db, input);
      cancelled++;
      orders.push(...cancelledOrders(input, result.cancelledIds));
    } catch (err) {
      if (err instanceof OpenOrderNotFoundError) continue;
      failures.push({ tradeId: row.id, error: err });
    }
  }
  return { cancelled, considered: open.length, orders, failures };
}

/** `trades.cancel_reason` of an order that was still open when its game ended. */
export const GAME_ENDED = 'GAME_ENDED';

/** Most open orders of ended games one {@link cancelOpenOrdersInEndedGames} call reads. */
const ENDED_GAME_CANCELS_PER_CALL = 200;

/**
 * Where {@link cancelOpenOrdersInEndedGames} stopped: the last trade id it read.
 * The worker keeps one across ticks, so orders that fail every time cannot
 * hold the first page forever; a short page wraps it back to the start.
 */
export class EndedGameCursor {
  after: string | null = null;
}

/**
 * Enforces that an ended game holds no open orders: cancels, with
 * {@link GAME_ENDED}, open orders whose game's status is `ended`, at most
 * `limit` per call in trade-id order, starting after `cursor` and moving it on
 * (the rest on the next call). An order that cannot be cancelled is returned in
 * `failures` and does not stop the others.
 *
 * @returns every order cancelled, bracket legs included, each with the reason stored on its row.
 */
export async function cancelOpenOrdersInEndedGames(
  db: Db,
  limit = ENDED_GAME_CANCELS_PER_CALL,
  cursor = new EndedGameCursor(),
): Promise<{ cancelled: CancelledOrder[]; failures: Array<{ tradeId: string; error: unknown }> }> {
  const { games, gamePlayers, trades } = schema;
  const open = await db
    .select({ id: trades.id, gamePlayerId: trades.gamePlayerId })
    .from(trades)
    .innerJoin(gamePlayers, eq(trades.gamePlayerId, gamePlayers.id))
    .innerJoin(games, eq(gamePlayers.gameId, games.id))
    .where(
      and(
        eq(games.status, 'ended'),
        orderIsOpen(),
        cursor.after === null ? undefined : gt(trades.id, cursor.after),
      ),
    )
    .orderBy(asc(trades.id))
    .limit(limit);
  cursor.after = open.length < limit ? null : (open[open.length - 1]?.id ?? null);

  const cancelled: CancelledOrder[] = [];
  const failures: Array<{ tradeId: string; error: unknown }> = [];
  for (const row of open) {
    const input = { gamePlayerId: row.gamePlayerId, tradeId: row.id, reason: GAME_ENDED };
    try {
      const result = await cancelOpenOrder(db, input);
      cancelled.push(...cancelledOrders(input, result.cancelledIds));
    } catch (err) {
      // Gone already: cancelled with its bracket entry earlier in this loop, or by another path.
      if (err instanceof OpenOrderNotFoundError) continue;
      failures.push({ tradeId: row.id, error: err });
    }
  }
  return { cancelled, failures };
}

/**
 * Cancels every open order whose `expiresAt` is in the past (`TIF_EXPIRED`),
 * releasing what it holds. An order that cannot be cancelled is returned in
 * `failures` and does not stop the others from expiring.
 *
 * @returns every order cancelled, each with the reason stored on its row: an
 *   expired bracket entry's legs go as `PARENT_CANCELLED`.
 */
export async function expireDayOrders(
  db: Db,
  now = new Date().toISOString(),
): Promise<{ cancelled: CancelledOrder[]; failures: Array<{ tradeId: string; error: unknown }> }> {
  const { trades } = schema;
  const expired = await db
    .select()
    .from(trades)
    .where(
      and(
        orderIsOpen(),
        sql`${trades.expiresAt} IS NOT NULL`,
        sql`${trades.expiresAt} < ${now}`,
      ),
    );

  const cancelled: CancelledOrder[] = [];
  const failures: Array<{ tradeId: string; error: unknown }> = [];
  for (const row of expired) {
    const input = { gamePlayerId: row.gamePlayerId, tradeId: row.id, reason: 'TIF_EXPIRED' };
    try {
      const result = await cancelOpenOrder(db, input);
      cancelled.push(...cancelledOrders(input, result.cancelledIds));
    } catch (err) {
      if (err instanceof OpenOrderNotFoundError) continue;
      failures.push({ tradeId: row.id, error: err });
    }
  }
  return { cancelled, failures };
}

/**
 * What the sweep did to one order (`tradeId`, owned by `gamePlayerId`).
 * `stage` is the order's status when the sweep read it, so callers can
 * announce pending settles and working fills differently.
 */
export type SweepOutcome =
  | {
      kind: 'filled';
      stage: OpenOrderStatus;
      tradeId: string;
      gamePlayerId: string;
      row: TradeRow;
      trade: Trade;
      result: ExecuteTradeResult;
    }
  | { kind: 'cancelled'; stage: OpenOrderStatus; tradeId: string; gamePlayerId: string; reason: string }
  /** A stop-limit crossed its stop; it now rests as a limit and fills on a later sweep. */
  | { kind: 'triggered'; stage: 'working'; tradeId: string; gamePlayerId: string; triggerPrice: number }
  /** The fill threw something unexpected; the order is still open and will be retried. */
  | { kind: 'failed'; stage: OpenOrderStatus; tradeId: string; gamePlayerId: string; error: unknown };

/**
 * One pass over every open order in an active game that has not reached its
 * end date (the stored status can lag the clock), while the market is open
 * (the caller decides that). Pending orders are filled first, at the current
 * quote; working orders fill when {@link isTriggered} holds and, for a bracket
 * leg, once its entry has filled. Every fill goes through {@link fillOpenOrder},
 * so a bracket leg's fill cancels its sibling. An order whose fill can no
 * longer be funded is cancelled through {@link cancelOpenOrder}, and a bracket
 * entry's legs with it, each reported as an outcome of its own.
 *
 * One quote per symbol, through the provider's batch path. With `fanOut`, at
 * most `maxSymbols` symbols per sweep and the rest on the following ones (their
 * orders wait, as they do when a quote fails); without it, every symbol.
 * A quote `options.canFill` refuses counts as no quote: outside the regular
 * session the worker passes the session-price check, so an order waits until
 * its symbol has traded in the session that is open.
 *
 * Outcomes are in processing order: every pending order before every working one.
 * One order never blocks another: an unexpected error becomes a `failed` outcome.
 */
export async function sweepOpenOrders(
  db: Db,
  provider: StockProvider,
  fanOut?: SweepFanOut,
  options: FillOptions = {},
): Promise<SweepOutcome[]> {
  const { games, gamePlayers, trades } = schema;
  const open = await db
    .select({ row: trades })
    .from(trades)
    .innerJoin(gamePlayers, eq(trades.gamePlayerId, gamePlayers.id))
    .innerJoin(games, eq(gamePlayers.gameId, games.id))
    // In SQL, as GameLifecycle.sweepStatuses compares: Postgres casts the ISO
    // parameter to the zone-less `timestamp` column, so instants are compared,
    // never the `YYYY-MM-DD HH:MM:SS` text it returns.
    .where(and(orderIsOpen(), eq(games.status, 'active'), gt(games.endDate, new Date().toISOString())));
  if (open.length === 0) return [];

  const rows = [
    ...open.filter(({ row }) => row.status === 'pending'),
    ...open.filter(({ row }) => row.status === 'working'),
  ].map(({ row }) => row);

  // Read once, before any fill: a bracket entry filled by this sweep arms its
  // legs for the next one, not this one.
  const armed = await filledParents(db, rows);
  const eligible = rows.filter((row) => row.parentTradeId == null || armed.has(row.parentTradeId));

  const symbols = [...new Set(eligible.map((row) => row.symbol))];
  const quotes = await quoteSymbols(
    provider,
    fanOut ? fanOut.rotation.take(symbols, fanOut.maxSymbols) : symbols,
    options.canFill,
  );
  const outcomes: SweepOutcome[] = [];

  for (const row of eligible) {
    const stage = row.status as OpenOrderStatus;
    const quote = quotes.get(row.symbol);
    if (quote == null) continue;
    const ids = { stage, tradeId: row.id, gamePlayerId: row.gamePlayerId };

    if (stage === 'working') {
      if (!isTriggered(row, quote)) continue;
      if (row.orderType === 'stop_limit' && row.stopTriggeredAt == null) {
        try {
          const flipped = await db
            .update(trades)
            .set({ stopTriggeredAt: new Date().toISOString() })
            .where(and(eq(trades.id, row.id), eq(trades.status, 'working'), isNull(trades.stopTriggeredAt)))
            .returning({ id: trades.id });
          if (flipped.length > 0) {
            outcomes.push({ kind: 'triggered', stage, tradeId: row.id, gamePlayerId: row.gamePlayerId, triggerPrice: quote });
          }
        } catch (err) {
          outcomes.push({ kind: 'failed', ...ids, error: err });
        }
        continue;
      }
    }

    try {
      // The quote is a network round-trip old, so the order may have been
      // cancelled since `row` was read: the fill's flip is guarded on the row
      // still being open and rolls everything back when it is not.
      const result = await fillOpenOrder(db, row, quote);
      outcomes.push({ kind: 'filled', ...ids, row, trade: result.trade, result });
      for (const sibling of siblingsCancelledBy(result, row.gamePlayerId)) {
        outcomes.push({ kind: 'cancelled', stage, ...sibling });
      }
    } catch (err) {
      if (err instanceof TradeError && err.code === 'ORDER_NOT_WORKING') continue;
      const reason = err instanceof TradeError ? unfillableReason(err, stage) : null;
      if (reason == null) {
        outcomes.push({ kind: 'failed', ...ids, error: err });
        continue;
      }
      try {
        const input = { gamePlayerId: row.gamePlayerId, tradeId: row.id, reason };
        const { cancelledIds } = await cancelOpenOrder(db, input);
        // A bracket entry takes its unfilled legs with it; each is an outcome of its own.
        for (const cancelled of cancelledOrders(input, cancelledIds)) {
          outcomes.push({ kind: 'cancelled', stage, ...cancelled });
        }
      } catch (cancelErr) {
        // Gone already: a cancel or another fill got there first.
        if (!(cancelErr instanceof OpenOrderNotFoundError)) {
          outcomes.push({ kind: 'failed', ...ids, error: cancelErr });
        }
      }
    }
  }
  return outcomes;
}

/**
 * The cancel reason for an order the sweep can no longer fill — the player's
 * cash or shares no longer cover it — or null when the error means something
 * else. Pending orders keep their historical `_AT_SETTLE` suffix.
 */
function unfillableReason(err: TradeError, stage: OpenOrderStatus): string | null {
  const at = stage === 'pending' ? 'SETTLE' : 'FILL';
  switch (err.code) {
    case 'INSUFFICIENT_FUNDS':
    case 'INSUFFICIENT_FUNDS_AT_FILL':
      return `INSUFFICIENT_FUNDS_AT_${at}`;
    case 'INSUFFICIENT_SHARES':
      return `INSUFFICIENT_SHARES_AT_${at}`;
    default:
      return null;
  }
}

/** Ids of the bracket entries, among `rows`' parents, that have filled. */
async function filledParents(db: Db, rows: TradeRow[]): Promise<Set<string>> {
  const parentIds = [...new Set(rows.map((r) => r.parentTradeId).filter((id): id is string => id != null))];
  if (parentIds.length === 0) return new Set();
  const { trades } = schema;
  const parents = await db
    .select({ id: trades.id })
    .from(trades)
    .where(and(inArray(trades.id, parentIds), eq(trades.status, 'executed')));
  return new Set(parents.map((p) => p.id));
}

/**
 * Current price per symbol, through the provider's batch path, which keys each
 * quote by the symbol asked for. A provider with no batch path is asked one
 * symbol at a time, at most {@link MAX_CONCURRENT_QUOTES} in flight. A symbol
 * with no usable quote — none came back, or `canFill` refused it — is left
 * out, and its orders wait for the next sweep.
 */
async function quoteSymbols(
  provider: StockProvider,
  symbols: string[],
  canFill: (quote: StockQuote) => boolean = () => true,
): Promise<Map<string, number>> {
  const prices = new Map<string, number>();
  if (symbols.length === 0) return prices;
  if (provider.getQuotes) {
    try {
      for (const [symbol, quote] of await provider.getQuotes(symbols)) {
        if (canFill(quote)) prices.set(symbol, quote.price);
      }
    } catch {
      // Best-effort like a single failed quote: every order waits for the next sweep.
    }
    return prices;
  }
  for (let start = 0; start < symbols.length; start += MAX_CONCURRENT_QUOTES) {
    const chunk = symbols.slice(start, start + MAX_CONCURRENT_QUOTES);
    const settled = await Promise.all(
      chunk.map(async (symbol) => {
        try {
          return [symbol, await provider.getQuote(symbol)] as const;
        } catch {
          return null;
        }
      }),
    );
    for (const entry of settled) if (entry && canFill(entry[1])) prices.set(entry[0], entry[1].price);
  }
  return prices;
}

/** True when `quote` meets a working order's trigger. Bracket-leg arming is the caller's. */
function isTriggered(row: TradeRow, quote: number): boolean {
  const direction = row.direction as TradeDirection;
  const crosses = (price: string | number | null, above: boolean): boolean =>
    above ? quote >= Number(price) : quote <= Number(price);
  switch (row.orderType as OrderType) {
    case 'market':
      // A bracket entry with no limit price fills on the next sweep.
      return true;
    case 'limit':
      return crosses(row.limitPrice, direction === 'sell');
    case 'stop':
      return crosses(row.stopPrice, direction === 'buy');
    case 'stop_limit':
      return row.stopTriggeredAt == null
        ? crosses(row.stopPrice, direction === 'buy')
        : crosses(row.limitPrice, direction === 'sell');
    case 'bracket':
      return false;
  }
}
