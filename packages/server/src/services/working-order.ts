import { eq, and } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import type {
  BracketRole,
  OrderType,
  TimeInForce,
  TradeDirection,
  WorkingOrder,
} from '@markettrader/shared';
import { TradeError } from '../providers/index.js';
import { assertTradableSymbol } from './symbol.js';
import type { ResolvedLimit } from '../limits/resolver.js';
import { assertOpenOrderCapacity } from '../limits/quota-counts.js';
import { reserveForOrder } from './order-reservation.js';
import { availableShares as availableSharesOf } from './holdings.js';

type TradeRow = typeof schema.trades.$inferSelect;

/**
 * Maps a `trades` row in the `working` or `pending` (resting-order) lifecycle
 * stage to the public {@link WorkingOrder} shape. Throws if the row is
 * actually executed/cancelled — callers should pre-filter.
 */
export function rowToWorkingOrder(row: TradeRow): WorkingOrder {
  return {
    id: row.id,
    gamePlayerId: row.gamePlayerId,
    symbol: row.symbol,
    direction: row.direction as TradeDirection,
    quantity: row.quantity,
    orderType: row.orderType as OrderType,
    timeInForce: row.timeInForce as TimeInForce,
    limitPrice: row.limitPrice == null ? null : Number(row.limitPrice),
    stopPrice: row.stopPrice == null ? null : Number(row.stopPrice),
    stopTriggeredAt: row.stopTriggeredAt ?? null,
    parentTradeId: row.parentTradeId ?? null,
    bracketRole: (row.bracketRole as BracketRole | null) ?? null,
    takeProfitPrice: row.takeProfitPrice == null ? null : Number(row.takeProfitPrice),
    stopLossPrice: row.stopLossPrice == null ? null : Number(row.stopLossPrice),
    expiresAt: row.expiresAt ?? null,
    reservedCash: row.reservedCash == null ? null : Number(row.reservedCash),
    placedAt: row.placedAt,
  };
}

/** Input shape for {@link placeWorkingOrder}. */
export interface PlaceWorkingOrderInput {
  gamePlayerId: string;
  symbol: string;
  direction: TradeDirection;
  quantity: number;
  orderType: OrderType;
  timeInForce: TimeInForce;
  limitPrice?: number;
  stopPrice?: number;
  /** Required when `orderType='bracket'`. */
  takeProfitPrice?: number;
  /** Required when `orderType='bracket'`. */
  stopLossPrice?: number;
  /**
   * The current quote. A stop or stop-limit is judged against it (the stop
   * must not be crossed already), and a bracket with a market entry is
   * reserved at it and has its exits judged against it. Those are refused
   * without one; a plain limit order does not need it.
   */
  referencePrice?: number;
  /** ISO 8601 expiry for day-TIF orders. Computed by the caller. */
  expiresAt?: string;
  /**
   * The caller's resolved `openOrders` limit. Resting rows are re-quoted by
   * the trigger worker and the price poller every tick, so the trade route
   * always passes it; omitting it skips the cap (service-level tests only).
   */
  openOrderLimit?: ResolvedLimit;
}

/**
 * Returns the cash currently available for new buys: `cashBalance` minus any
 * cash already reserved by pending/working buy orders for this player.
 *
 * `cashBalance` itself already excludes reservations made by pending market
 * orders (see {@link reservePendingTrade}) — this helper subtracts the
 * additional reservations held by `working` rows in the same way.
 */
export async function availableCash(db: Db, gamePlayerId: string): Promise<number> {
  const { gamePlayers } = schema;
  const [player] = await db
    .select({ cashBalance: gamePlayers.cashBalance })
    .from(gamePlayers)
    .where(eq(gamePlayers.id, gamePlayerId))
    .limit(1);
  if (!player) throw new Error(`GamePlayer not found: ${gamePlayerId}`);
  return Number(player.cashBalance);
}

/**
 * Returns the shares currently available to sell for `(gamePlayerId, symbol)`:
 * those owned minus those already committed to open sell orders.
 */
export function availableShares(db: Db, gamePlayerId: string, symbol: string): Promise<number> {
  return availableSharesOf(db, { gamePlayerId, symbol });
}

/** One bracket exit on the wrong side of its entry. */
export interface BracketExitIssue {
  field: 'takeProfitPrice' | 'stopLossPrice';
  message: string;
}

/**
 * The exits of a bracket that sit on the wrong side of `entry`: a buy needs
 * take-profit > entry > stop-loss, a sell take-profit < entry < stop-loss.
 * An exit at or past the entry would fire as soon as the entry fills. Absent
 * exits are not judged here.
 */
export function bracketExitIssues(
  direction: TradeDirection,
  entry: number,
  takeProfitPrice: number | undefined,
  stopLossPrice: number | undefined,
): BracketExitIssue[] {
  const issues: BracketExitIssue[] = [];
  const long = direction === 'buy';
  if (takeProfitPrice != null && (long ? takeProfitPrice <= entry : takeProfitPrice >= entry)) {
    issues.push({
      field: 'takeProfitPrice',
      message: `For a ${direction} bracket, takeProfitPrice must be ${long ? 'above' : 'below'} the entry price (${entry})`,
    });
  }
  if (stopLossPrice != null && (long ? stopLossPrice >= entry : stopLossPrice <= entry)) {
    issues.push({
      field: 'stopLossPrice',
      message: `For a ${direction} bracket, stopLossPrice must be ${long ? 'below' : 'above'} the entry price (${entry})`,
    });
  }
  return issues;
}

/**
 * Why a stop at `stopPrice` cannot rest against `quote`, or null when it can.
 * A buy stop waits above the market and a sell stop below it. One at or past
 * the quote is already crossed: the next sweep would fire it as a market order
 * at a price the player did not choose.
 */
export function stopPriceIssue(direction: TradeDirection, stopPrice: number, quote: number): string | null {
  const buy = direction === 'buy';
  if (buy ? stopPrice > quote : stopPrice < quote) return null;
  return `For a ${direction} stop, stopPrice must be ${buy ? 'above' : 'below'} the current price (${quote})`;
}

/** Refuses a stop or stop-limit whose stop is already crossed, or that no quote can judge. */
function assertStopRests(input: PlaceWorkingOrderInput, stopPrice: number): void {
  const quote = input.referencePrice;
  if (quote == null || quote <= 0) {
    throw new TradeError(
      'INVALID_ORDER',
      'A stop order needs a current quote to check its stopPrice against; try again',
    );
  }
  const issue = stopPriceIssue(input.direction, stopPrice, quote);
  if (issue) throw new TradeError('INVALID_ORDER', issue);
}

/**
 * Validates the shape of a working-order input. Throws `TradeError('INVALID_ORDER')`
 * with a descriptive message on logical inconsistencies. Quantity validity
 * is enforced separately by the existing `validateBuy`/`validateSell` helpers
 * called from the route layer.
 */
function validateWorkingOrderShape(input: PlaceWorkingOrderInput): void {
  const { orderType, limitPrice, stopPrice, takeProfitPrice, stopLossPrice, direction } = input;

  if (!Number.isInteger(input.quantity) || input.quantity < 1) {
    throw new TradeError('INVALID_QUANTITY', 'Quantity must be a positive integer');
  }

  // A working row outlives the request that created it and is handed back to
  // the provider on every worker tick, so the ticker has to be well-formed
  // before it is stored — not merely short enough.
  assertTradableSymbol(input.symbol);

  switch (orderType) {
    case 'limit':
      if (limitPrice == null || limitPrice <= 0) {
        throw new TradeError('INVALID_ORDER', 'Limit orders require a positive limitPrice');
      }
      break;
    case 'stop':
      if (stopPrice == null || stopPrice <= 0) {
        throw new TradeError('INVALID_ORDER', 'Stop orders require a positive stopPrice');
      }
      assertStopRests(input, stopPrice);
      break;
    case 'stop_limit':
      if (limitPrice == null || limitPrice <= 0 || stopPrice == null || stopPrice <= 0) {
        throw new TradeError(
          'INVALID_ORDER',
          'Stop-limit orders require both stopPrice and limitPrice',
        );
      }
      assertStopRests(input, stopPrice);
      break;
    case 'bracket': {
      if (takeProfitPrice == null || stopLossPrice == null) {
        throw new TradeError(
          'INVALID_ORDER',
          'Bracket orders require both takeProfitPrice and stopLossPrice',
        );
      }
      if (takeProfitPrice <= 0 || stopLossPrice <= 0) {
        throw new TradeError('INVALID_ORDER', 'Bracket prices must be positive');
      }
      if (direction === 'buy' && takeProfitPrice <= stopLossPrice) {
        throw new TradeError(
          'INVALID_ORDER',
          'For a long bracket, takeProfitPrice must be greater than stopLossPrice',
        );
      }
      if (direction === 'sell' && takeProfitPrice >= stopLossPrice) {
        throw new TradeError(
          'INVALID_ORDER',
          'For a short bracket, takeProfitPrice must be less than stopLossPrice',
        );
      }
      // The entry is its limit, or for a market entry the quote it is placed
      // at. With neither, the exits cannot be judged, so the order is refused
      // rather than left to fire the moment it fills.
      const entry = limitPrice ?? input.referencePrice;
      if (entry == null || entry <= 0) {
        throw new TradeError(
          'INVALID_ORDER',
          'A bracket with a market entry needs a current quote to check its exits against; set an entry limit or try again',
        );
      }
      const [issue] = bracketExitIssues(direction, entry, takeProfitPrice, stopLossPrice);
      if (issue) throw new TradeError('INVALID_ORDER', issue.message);
      break;
    }
    case 'market':
      throw new TradeError(
        'INVALID_ORDER',
        'Market orders are not placed as working orders',
      );
  }
}

/**
 * Computes the cash to reserve for a buy. Uses the most-conservative price the
 * order could fill at: `limitPrice` for limit/stop_limit (the ceiling),
 * `stopPrice` for plain stops (best estimate at trigger; if the quote gaps
 * higher, the worker will cancel with `INSUFFICIENT_FUNDS_AT_FILL`).
 */
function computeBuyReservation(input: PlaceWorkingOrderInput): number {
  const { orderType, limitPrice, stopPrice, referencePrice, quantity } = input;
  const unit =
    orderType === 'limit' || orderType === 'stop_limit'
      ? (limitPrice as number)
      : orderType === 'stop'
        ? (stopPrice as number)
        : (referencePrice ?? 0);
  return unit * quantity;
}

/**
 * Places a non-market order. For limit/stop/stop_limit this inserts a single
 * `working` row with the appropriate cash/share reservation. For bracket
 * orders this inserts three rows in one transaction: the entry plus two
 * children that stay `working` (skipped by the evaluator until the parent
 * fills, via the `parentTradeId IS NULL OR parent.status='executed'` filter).
 *
 * @throws {TradeError} — `INSUFFICIENT_FUNDS` / `INSUFFICIENT_SHARES` /
 *   `INVALID_QUANTITY` / `INVALID_ORDER`, and {@link LimitExceededError} when
 *   the open-order cap is reached.
 */
export async function placeWorkingOrder(
  db: Db,
  input: PlaceWorkingOrderInput,
): Promise<WorkingOrder[]> {
  validateWorkingOrderShape(input);

  const { trades } = schema;
  const {
    gamePlayerId,
    symbol,
    direction,
    quantity,
    orderType,
    timeInForce,
    limitPrice,
    stopPrice,
    takeProfitPrice,
    stopLossPrice,
    expiresAt,
    openOrderLimit,
  } = input;

  // Preflight checks against current availability — done outside the txn so
  // the error path stays cheap. They are advisory only: the reservation writes
  // inside the txn carry their own guard predicates, which is what actually
  // stops two concurrent placements from both passing preflight.
  if (orderType === 'bracket') {
    // Entry-direction reservation only; the children are implicit until parent fills.
    if (direction === 'buy') {
      const cash = await availableCash(db, gamePlayerId);
      const need = (limitPrice ?? input.referencePrice ?? 0) * quantity;
      if (need <= 0) {
        throw new TradeError(
          'INVALID_ORDER',
          'Cannot determine bracket reservation without a limit or reference price',
        );
      }
      if (need > cash) {
        throw new TradeError('INSUFFICIENT_FUNDS', 'Insufficient cash for bracket entry');
      }
    } else {
      const avail = await availableShares(db, gamePlayerId, symbol);
      if (quantity > avail) {
        throw new TradeError('INSUFFICIENT_SHARES', 'Insufficient shares for bracket entry');
      }
    }
  } else if (direction === 'buy') {
    const cash = await availableCash(db, gamePlayerId);
    const need = computeBuyReservation(input);
    if (need <= 0) {
      throw new TradeError('INVALID_ORDER', 'Cannot determine cash reservation');
    }
    if (need > cash) {
      throw new TradeError('INSUFFICIENT_FUNDS', 'Insufficient cash to reserve order');
    }
  } else {
    const avail = await availableShares(db, gamePlayerId, symbol);
    if (quantity > avail) {
      throw new TradeError('INSUFFICIENT_SHARES', 'Insufficient shares to reserve order');
    }
  }

  return db.transaction(async (tx) => {
    await assertOpenOrderCapacity(tx, gamePlayerId, orderType === 'bracket' ? 3 : 1, openOrderLimit);

    if (orderType === 'bracket') {
      // Insert parent (entry) — uses `limit` semantics if limitPrice is set,
      // otherwise `market` (executes at next available quote when triggered).
      const entryOrderType: OrderType = limitPrice != null ? 'limit' : 'market';
      // Bracket parents (market entries) don't have a "trigger" — they
      // execute on the next worker tick at the current quote. We still
      // store them as `working` so the worker picks them up; the evaluator
      // treats a working market-entry as immediately fillable.
      const [parent] = await tx
        .insert(trades)
        .values({
          gamePlayerId,
          symbol,
          direction,
          quantity,
          status: 'working',
          orderType: entryOrderType,
          timeInForce,
          limitPrice: limitPrice ?? null,
          parentTradeId: null,
          bracketRole: 'entry',
          takeProfitPrice: takeProfitPrice ?? null,
          stopLossPrice: stopLossPrice ?? null,
          expiresAt: expiresAt ?? null,
          // Cash reservation on the parent: a buy entry's cost. A sell entry
          // reserves shares instead, on the holding.
          reservedPrice: limitPrice ?? input.referencePrice ?? null,
          reservedCash:
            direction === 'buy'
              ? (limitPrice ?? input.referencePrice ?? 0) * quantity
              : null,
        })
        .returning();
      if (!parent) throw new Error('Failed to insert bracket parent');
      // Only the entry reserves; the legs below take nothing of their own.
      await reserveForOrder(tx, parent, {
        funds: 'Insufficient cash for bracket entry',
        shares: 'Insufficient shares for bracket entry',
      });

      // Children: opposite direction. They become eligible only after parent fills.
      const childDirection: TradeDirection = direction === 'buy' ? 'sell' : 'buy';
      const [tp] = await tx
        .insert(trades)
        .values({
          gamePlayerId,
          symbol,
          direction: childDirection,
          quantity,
          status: 'working',
          orderType: 'limit',
          timeInForce,
          limitPrice: takeProfitPrice!,
          parentTradeId: parent.id,
          bracketRole: 'take_profit',
          expiresAt: expiresAt ?? null,
        })
        .returning();
      if (!tp) throw new Error('Failed to insert TP child');

      const [sl] = await tx
        .insert(trades)
        .values({
          gamePlayerId,
          symbol,
          direction: childDirection,
          quantity,
          status: 'working',
          orderType: 'stop',
          timeInForce,
          stopPrice: stopLossPrice!,
          parentTradeId: parent.id,
          bracketRole: 'stop_loss',
          expiresAt: expiresAt ?? null,
        })
        .returning();
      if (!sl) throw new Error('Failed to insert SL child');

      return [rowToWorkingOrder(parent), rowToWorkingOrder(tp), rowToWorkingOrder(sl)];
    }

    const [row] = await tx
      .insert(trades)
      .values({
        gamePlayerId,
        symbol,
        direction,
        quantity,
        status: 'working',
        orderType,
        timeInForce,
        limitPrice: limitPrice ?? null,
        stopPrice: stopPrice ?? null,
        reservedPrice: limitPrice ?? stopPrice ?? input.referencePrice ?? null,
        reservedCash: direction === 'buy' ? computeBuyReservation(input) : null,
        expiresAt: expiresAt ?? null,
      })
      .returning();
    if (!row) throw new Error('Failed to insert working order');
    await reserveForOrder(tx, row, {
      funds: 'Insufficient cash to reserve order',
      shares: 'Insufficient shares to reserve order',
    });
    return [rowToWorkingOrder(row)];
  });
}

/**
 * Lists working orders for a player. By default returns all open orders;
 * pass `{ openOnly: false }` to include executed/cancelled in placedAt order.
 */
export async function listWorkingOrders(
  db: Db,
  gamePlayerId: string,
): Promise<WorkingOrder[]> {
  const { trades } = schema;
  const rows = await db
    .select()
    .from(trades)
    .where(and(eq(trades.gamePlayerId, gamePlayerId), eq(trades.status, 'working')));
  return rows
    .sort((a, b) => a.placedAt.localeCompare(b.placedAt))
    .map(rowToWorkingOrder);
}
