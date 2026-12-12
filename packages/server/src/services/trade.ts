import { eq, and } from 'drizzle-orm';
import { SpanStatusCode } from '@opentelemetry/api';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import type { TradeDirection, Trade } from '@markettrader/shared';
import { TradeError } from '../providers/index.js';
import { meters, tracer } from '../observability/telemetry.js';
import { applyTradeStats, applyPositionCloseStats } from './game-player-stats.js';
import { heldCash, holdsOwnReservation, holdsShares, settleFill, type OpenOrderHold } from './order-reservation.js';
import { cancelOcoSiblings, orderIsOpen } from './open-order.js';
import { availableShares, type HoldingsTx } from './holdings.js';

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

/** Parameters required to execute a trade against the database. */
export interface ExecuteTradeParams {
  gamePlayerId: string;
  symbol: string;
  direction: TradeDirection;
  quantity: number;
  /** Execution price — the last fetched market price at time of trade. */
  price: number;
  /**
   * The resting (`working` or `pending`) order this trade fills, as read from
   * its row: what it holds is derived from those columns, never described by
   * hand. Its row is flipped to `executed` rather than a new row inserted, so
   * `placedAt` and the order metadata survive; the flip is guarded on the row
   * still being open, so a concurrent cancel wins. Use {@link fillOpenOrder}.
   */
  openOrder?: OpenOrderHold;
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
 * Cash and shares move through `settleFill` (`services/order-reservation.ts`),
 * which also consumes whatever a filled resting order held.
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
async function executeTraced(db: Db | HoldingsTx, params: ExecuteTradeParams): Promise<OpenOrderFillResult> {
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
 * same transaction, whoever fills it (trigger worker or admin). Given a
 * caller's transaction, the fill runs inside it (as a savepoint), so the
 * caller's checks and writes there commit or roll back with it.
 *
 * @throws {TradeError} as {@link executeTrade}; `ORDER_NOT_WORKING` when the
 *   order was cancelled or filled before this call could claim it.
 */
export function fillOpenOrder(
  db: Db | HoldingsTx,
  row: typeof schema.trades.$inferSelect,
  price: number,
): Promise<OpenOrderFillResult> {
  return executeTraced(db, {
    gamePlayerId: row.gamePlayerId,
    symbol: row.symbol,
    direction: row.direction as TradeDirection,
    quantity: row.quantity,
    price,
    openOrder: row,
  });
}

/** The transaction itself. Split out so {@link executeTrade} stays a thin telemetry wrapper. */
async function runTrade(db: Db | HoldingsTx, params: ExecuteTradeParams): Promise<OpenOrderFillResult> {
  const { gamePlayerId, symbol, direction, quantity, price, openOrder } = params;
  const { gamePlayers, portfolios, trades } = schema;
  const position = { gamePlayerId, symbol };
  const executedAt = params.executedAt ?? new Date().toISOString();
  const orderNotWorking = () =>
    new TradeError('ORDER_NOT_WORKING', 'Order is no longer in a fillable state (likely cancelled).');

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

    // These checks only produce the precise error; the guarded writes in
    // settleFill are what actually hold under concurrency. A resting buy is
    // checked against its balance plus the cash it reserved; a sell that
    // reserved its shares at placement has nothing left to check but the quantity.
    if (direction === 'buy') {
      validateBuy(cashBalance + heldCash(openOrder), price, quantity);
    } else if (!holdsShares(openOrder)) {
      validateSell(await availableShares(tx, position), quantity);
    } else if (!Number.isInteger(quantity) || quantity < 1) {
      throw new TradeError('INVALID_QUANTITY', 'Quantity must be a positive integer');
    }

    const sold = await settleFill(
      tx,
      { gamePlayerId, symbol, direction, quantity, price, executedAt, order: openOrder },
      orderNotWorking,
    );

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
        .where(and(eq(trades.id, openOrder.id), orderIsOpen()))
        .returning();
      if (!updated) throw orderNotWorking();
      trade = updated;
      if (!holdsOwnReservation(openOrder) && openOrder.parentTradeId != null) {
        // After this order's own flip, so the fill keeps the lock order every
        // order write uses: cash, holding, then trade rows.
        cancelledSiblingIds = await cancelOcoSiblings(tx, openOrder.parentTradeId, openOrder.id);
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
