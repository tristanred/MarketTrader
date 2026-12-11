import { eq, and, gte, sql } from 'drizzle-orm';
import { SpanStatusCode } from '@opentelemetry/api';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import type { TradeDirection, Trade } from '@markettrader/shared';
import { TradeError } from '../providers/index.js';
import { meters, tracer } from '../observability/telemetry.js';
import { applyTradeStats, applyPositionCloseStats } from './game-player-stats.js';
import { holdsOwnReservation, isOrderOpen } from './order-reservation.js';
import { cancelOcoSiblings, orderIsOpen } from './open-order.js';
import {
  addShares,
  availableShares,
  HoldingInvariantError,
  removeAvailableShares,
  removeReservedShares,
  type RemovedShares,
} from './holdings.js';

/**
 * Validates that a buy order can be filled given the player's current cash.
 * Throws {@link TradeError} if quantity is not a positive integer or if the
 * total cost exceeds `cashBalance`.
 */
export function validateBuy(cashBalance: number, price: number, quantity: number): void {
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw new TradeError('INVALID_QUANTITY', 'Quantity must be a positive integer');
  }
  if (quantity * price > cashBalance) {
    throw new TradeError('INSUFFICIENT_FUNDS', 'Insufficient cash balance for this purchase');
  }
}

/**
 * Validates that a sell order can be filled given the player's current holding.
 * Throws {@link TradeError} if quantity is not a positive integer or if it
 * exceeds the shares currently held.
 */
export function validateSell(currentQuantity: number, quantity: number): void {
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw new TradeError('INVALID_QUANTITY', 'Quantity must be a positive integer');
  }
  if (quantity > currentQuantity) {
    throw new TradeError('INSUFFICIENT_SHARES', 'Insufficient shares for this sale');
  }
}

/**
 * Returns the new weighted-average cost basis after buying additional shares.
 *
 * @param existingQty - Shares already held before this purchase.
 * @param existingAvg - Current average cost basis per share.
 * @param newQty      - Shares being purchased.
 * @param newPrice    - Price per share for this purchase.
 */
export function computeNewAvgCostBasis(
  existingQty: number,
  existingAvg: number,
  newQty: number,
  newPrice: number,
): number {
  const total = existingQty + newQty;
  if (total === 0) return newPrice;
  return (existingQty * existingAvg + newQty * newPrice) / total;
}

/**
 * Returns unrealized profit/loss for a holding at the current market price.
 * Positive means the position is profitable; negative means a loss.
 */
export function computeUnrealizedPnL(
  quantity: number,
  avgCostBasis: number,
  currentPrice: number,
): number {
  return (currentPrice - avgCostBasis) * quantity;
}

/** What a resting order brings to its own fill. */
export interface OpenOrderFill {
  /**
   * The resting `trades` row. It is flipped to `executed` instead of a new row
   * being inserted, so `placedAt` and the order metadata survive; the flip is
   * guarded on the row still being open, so a concurrent cancel wins.
   */
  tradeId: string;
  /** Cash a buy took out of the balance at placement; released into the fill. */
  reservedCash: number;
  /**
   * Whether a sell committed its shares at placement ({@link holdsOwnReservation}),
   * so the fill sells reserved shares. False for a bracket take-profit/stop-loss
   * leg, which reserved nothing and sells from what is available now.
   */
  sharesReserved: boolean;
  /**
   * The bracket entry, when the order is one of its take-profit/stop-loss
   * legs. The fill cancels the other leg in its own transaction (one-cancels-other).
   */
  ocoParentTradeId: string | null;
}

/** Parameters required to execute a trade against the database. */
export interface ExecuteTradeParams {
  gamePlayerId: string;
  symbol: string;
  direction: TradeDirection;
  quantity: number;
  /** Execution price — the last fetched market price at time of trade. */
  price: number;
  /**
   * Set when the trade is the fill of an order that is already resting
   * (`working` or `pending`). Build it with {@link fillOpenOrder}, which reads
   * every field from the order row, rather than by hand.
   */
  openOrder?: OpenOrderFill;
  /**
   * Optional ISO 8601 override for the trade's `executedAt` column. Used only
   * by the `tools/seed-game-history` utility to backdate synthetic trades.
   *
   * MUST NOT be forwarded from any HTTP request body. All route handlers
   * (`routes/trading.ts`, `routes/admin/trades.ts`) and worker call sites
   * (`services/working-order.ts`) construct `ExecuteTradeParams` explicitly
   * field-by-field — never spread untrusted input into it.
   */
  executedAt?: string;
}

/** Returned by {@link executeTrade}. Carries derived data needed for downstream event emits. */
export interface ExecuteTradeResult {
  trade: Trade;
  /** Realized P&L of a sell, against the holding's average cost. 0 for buys. */
  realizedPnl: number;
  /** Realized P&L as a fraction of cost basis. 0 for buys. */
  realizedPnlPct: number;
  /** ms between the position's open and this sell. 0 for buys. */
  holdDurationMs: number;
  /** True iff this sell brought the position to 0. False for buys and partial sells. */
  fullyClosed: boolean;
  /** Worst unrealized P&L fraction the sold position recorded while held. Null for buys and positions without marks. */
  troughPnlPct: number | null;
  /** Distinct symbols (qty > 0) held by the player after the trade. */
  distinctSymbols: number;
}

/** Returned by {@link fillOpenOrder}: the fill plus what it cancelled. */
export interface OpenOrderFillResult extends ExecuteTradeResult {
  /** OCO siblings the fill cancelled (`OCO_SIBLING_FILLED`); empty unless the order was a bracket leg. */
  cancelledSiblingIds: string[];
}

/**
 * Atomically executes a trade and updates the player's cash balance and portfolio.
 *
 * For a **buy**: deducts `quantity × price` from cash, upserts the portfolio
 * row with a recalculated average cost basis, and inserts a trade record.
 *
 * For a **sell**: credits `quantity × price` to cash, reduces the holding
 * (closing the position when no shares are left), and inserts a trade record.
 * Every share write goes through `services/holdings.ts`.
 *
 * All mutations run inside a single SQLite transaction so that a failure
 * at any step leaves the database unchanged.
 *
 * @throws {Error} if the `gamePlayerId` does not exist.
 * @throws {TradeError} if the order fails validation (see {@link validateBuy} /
 *   {@link validateSell}).
 * @throws {HoldingInvariantError} if an open sell's shares are not reserved on its holding.
 */
export function executeTrade(db: Db, params: ExecuteTradeParams): Promise<ExecuteTradeResult> {
  return executeTraced(db, params);
}

/** {@link executeTrade} with the fill's side effects on other orders kept in the result. */
async function executeTraced(db: Db, params: ExecuteTradeParams): Promise<OpenOrderFillResult> {
  const startedAt = Date.now();
  // `resting` fills come from the trigger/settlement workers, `immediate` ones
  // straight off the trade endpoint. Worth separating: they have very different
  // latency profiles and only one of them has a player waiting on it.
  const mode = params.openOrder != null ? 'resting' : 'immediate';

  return tracer.startActiveSpan(
    'trade.execute',
    {
      attributes: {
        'trade.symbol': params.symbol,
        'trade.direction': params.direction,
        'trade.quantity': params.quantity,
        'trade.mode': mode,
      },
    },
    async (span) => {
      try {
        const result = await runTrade(db, params);
        meters.tradesExecuted.add(1, { side: params.direction, mode });
        return result;
      } catch (err) {
        span.recordException(err instanceof Error ? err : new Error(String(err)));
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw err;
      } finally {
        meters.tradeDuration.record(Date.now() - startedAt, { side: params.direction });
        span.end();
      }
    },
  );
}

/**
 * Fills a resting order at `price`. Everything the fill needs to know about
 * the order — its reserved cash, whether it holds its own shares, its OCO
 * sibling — is read from `row`, so no caller can describe an order differently
 * from how it was placed. Filling a bracket leg cancels the other leg in the
 * same transaction, whoever fills it (trigger worker or admin).
 *
 * @throws {TradeError} as {@link executeTrade}; `ORDER_NOT_WORKING` when the
 *   order was cancelled or filled before this call could claim it.
 */
export function fillOpenOrder(
  db: Db,
  row: typeof schema.trades.$inferSelect,
  price: number,
): Promise<OpenOrderFillResult> {
  return executeTraced(db, {
    gamePlayerId: row.gamePlayerId,
    symbol: row.symbol,
    direction: row.direction as TradeDirection,
    quantity: row.quantity,
    price,
    openOrder: {
      tradeId: row.id,
      reservedCash: Number(row.reservedCash ?? 0),
      sharesReserved: holdsOwnReservation(row),
      ocoParentTradeId: holdsOwnReservation(row) ? null : row.parentTradeId,
    },
  });
}

/** The transaction itself. Split out so {@link executeTrade} stays a thin telemetry wrapper. */
async function runTrade(db: Db, params: ExecuteTradeParams): Promise<OpenOrderFillResult> {
  const { gamePlayerId, symbol, direction, quantity, price, openOrder } = params;
  const { gamePlayers, portfolios, trades } = schema;
  const reservedCash = openOrder?.reservedCash ?? 0;
  const position = { gamePlayerId, symbol };
  const executedAt = params.executedAt ?? new Date().toISOString();

  const cost = quantity * price;

  // Everything the trade is validated against is read inside the transaction,
  // and the cash and share writes are relative and carry their own guard
  // predicate. Reading first and writing an absolute value would let two
  // orders for the same player both pass their check against one balance and
  // both write the same post-trade figure — the player keeps both positions
  // and pays for one.
  const settled = await db.transaction(async (tx) => {
    const [player] = await tx
      .select({ cashBalance: gamePlayers.cashBalance })
      .from(gamePlayers)
      .where(eq(gamePlayers.id, gamePlayerId))
      .limit(1);

    if (!player) throw new Error(`GamePlayer not found: ${gamePlayerId}`);

    const cashBalance = Number(player.cashBalance);

    // These checks only produce the precise error; the guarded writes below
    // are what actually hold under concurrency. A resting buy is checked
    // against its balance plus the cash it reserved; a sell that reserved its
    // shares at placement has nothing left to check but the quantity.
    if (direction === 'buy') {
      validateBuy(cashBalance + reservedCash, price, quantity);
    } else if (!openOrder?.sharesReserved) {
      validateSell(await availableShares(tx, position), quantity);
    } else if (!Number.isInteger(quantity) || quantity < 1) {
      throw new TradeError('INVALID_QUANTITY', 'Quantity must be a positive integer');
    }

    if (direction === 'buy') {
      // A resting buy's reservation is already out of cashBalance, so only the
      // shortfall above it has to come from the live balance — and it may be
      // negative, which just refunds the unused part of the reservation.
      const fromBalance = cost - reservedCash;
      const deducted = await tx
        .update(gamePlayers)
        .set({ cashBalance: sql`${gamePlayers.cashBalance} - ${fromBalance}` })
        .where(and(eq(gamePlayers.id, gamePlayerId), gte(gamePlayers.cashBalance, fromBalance)))
        .returning({ id: gamePlayers.id });
      if (deducted.length === 0) {
        throw new TradeError('INSUFFICIENT_FUNDS', 'Insufficient cash balance for this purchase');
      }
    } else {
      await tx
        .update(gamePlayers)
        .set({ cashBalance: sql`${gamePlayers.cashBalance} + ${cost}` })
        .where(eq(gamePlayers.id, gamePlayerId));
    }

    let sold: RemovedShares | null = null;
    if (direction === 'buy') {
      await addShares(tx, position, quantity, price, executedAt);
    } else if (openOrder?.sharesReserved) {
      try {
        sold = await removeReservedShares(tx, position, quantity);
      } catch (err) {
        // A cancel that committed first has already released these shares; that
        // is the ordinary lost race, not a broken holding.
        if (err instanceof HoldingInvariantError && !(await isOrderOpen(tx, openOrder.tradeId))) {
          throw new TradeError(
            'ORDER_NOT_WORKING',
            'Order is no longer in a fillable state (likely cancelled).',
          );
        }
        throw err;
      }
    } else {
      sold = await removeAvailableShares(tx, position, quantity);
    }

    // Close metrics come from the row the sell itself updated, so every sell
    // has them — immediate, resting, pending or bracket leg alike.
    const realizedPnl = sold ? (price - sold.avgCostBasis) * quantity : 0;
    const realizedPnlPct = sold && sold.avgCostBasis > 0 ? price / sold.avgCostBasis - 1 : 0;
    const holdDurationMs = sold?.openedAt
      ? new Date(executedAt).getTime() - new Date(sold.openedAt).getTime()
      : 0;
    const fullyClosed = sold != null && sold.remainingQuantity === 0;
    const troughPnlPct = sold?.troughPnlPct ?? null;

    // Stats writers must run inside the same tx as the trade write: trade-level
    // stats for every executed trade here, position-close stats for every sell
    // further down, once the trade row gives the close its timestamp.
    await applyTradeStats(tx as unknown as Db, {
      gamePlayerId,
      direction,
      symbol,
      quantity,
      price,
      executedAt,
    });

    let trade: typeof trades.$inferSelect | undefined;
    let cancelledSiblingIds: string[] = [];
    if (openOrder) {
      // Guard: only flip if still in working/pending — protects against a
      // concurrent user cancel having already terminated the order.
      const [updated] = await tx
        .update(trades)
        .set({
          status: 'executed',
          price,
          executedAt,
          reservedPrice: null,
          reservedCash: null,
        })
        .where(and(eq(trades.id, openOrder.tradeId), orderIsOpen()))
        .returning();
      if (!updated) {
        throw new TradeError(
          'ORDER_NOT_WORKING',
          'Order is no longer in a fillable state (likely cancelled).',
        );
      }
      trade = updated;
      if (openOrder.ocoParentTradeId != null) {
        // After this order's own flip, so the fill keeps the lock order every
        // order write uses: cash, holding, then trade rows.
        cancelledSiblingIds = await cancelOcoSiblings(tx, openOrder.ocoParentTradeId, openOrder.tradeId);
      }
    } else {
      const [inserted] = await tx
        .insert(trades)
        .values({
          gamePlayerId,
          symbol,
          direction,
          quantity,
          status: 'executed',
          price,
          executedAt,
        })
        .returning();
      trade = inserted;
    }

    if (!trade) throw new Error('Failed to insert trade');
    if (trade.price == null || trade.executedAt == null) {
      throw new Error('Trade insert returned null price/executedAt');
    }

    if (sold) {
      await applyPositionCloseStats(tx as unknown as Db, {
        gamePlayerId,
        realizedPnl,
        realizedPnlPct,
        holdDurationMs,
        closedAt: trade.executedAt,
      });
    }

    const result: Trade = {
      id: trade.id,
      gamePlayerId: trade.gamePlayerId,
      symbol: trade.symbol,
      direction: trade.direction as TradeDirection,
      quantity: trade.quantity,
      price: Number(trade.price),
      executedAt: trade.executedAt,
    };
    return {
      trade: result,
      realizedPnl,
      realizedPnlPct,
      holdDurationMs,
      fullyClosed,
      troughPnlPct,
      cancelledSiblingIds,
    };
  });

  const symbolsAfter = await db
    .select({ id: portfolios.id })
    .from(portfolios)
    .where(eq(portfolios.gamePlayerId, gamePlayerId));
  const distinctSymbols = symbolsAfter.length;

  return { ...settled, distinctSymbols };
}
