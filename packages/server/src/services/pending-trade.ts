import { eq, and, gte, sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import type { PendingTrade, TradeDirection, Trade } from '@markettrader/shared';
import type { StockProvider } from '../providers/index.js';
import { TradeError } from '../providers/index.js';
import { fillOpenOrder, validateBuy, validateSell, type ExecuteTradeResult } from './trade.js';
import { assertTradableSymbol } from './symbol.js';
import type { ResolvedLimit } from '../limits/resolver.js';
import { assertOpenOrderCapacity } from '../limits/quota-counts.js';

/** Parameters for queueing a trade that will settle at next market open. */
export interface ReservePendingParams {
  gamePlayerId: string;
  symbol: string;
  direction: TradeDirection;
  quantity: number;
  /** Reference price used to lock cash for buys. Should be the last-known price. */
  reservedPrice: number;
  /** The caller's resolved `openOrders` limit — see `PlaceWorkingOrderInput.openOrderLimit`. */
  openOrderLimit?: ResolvedLimit;
}

function rowToPending(row: typeof schema.trades.$inferSelect): PendingTrade {
  if (row.reservedPrice == null) {
    throw new Error(`pending trade ${row.id} missing reservedPrice`);
  }
  return {
    id: row.id,
    gamePlayerId: row.gamePlayerId,
    symbol: row.symbol,
    direction: row.direction as TradeDirection,
    quantity: row.quantity,
    reservedPrice: Number(row.reservedPrice),
    reservedCash: row.reservedCash == null ? null : Number(row.reservedCash),
    placedAt: row.placedAt,
  };
}

/**
 * Queues a trade for settlement at next market open. For a buy, deducts
 * `quantity × reservedPrice` from the player's cash to prevent double-spending.
 * For a sell, decrements the holding (deleting the portfolio row at zero) so
 * the shares can't be sold twice. The lock is released by either
 * {@link cancelPendingTrade} or {@link settlePendingTrades}.
 *
 * @throws {TradeError} `INSUFFICIENT_FUNDS` / `INSUFFICIENT_SHARES` /
 *   `INVALID_QUANTITY` / `INVALID_SYMBOL` on validation failure, and
 *   {@link LimitExceededError} when the open-order cap is reached.
 */
export async function reservePendingTrade(
  db: Db,
  params: ReservePendingParams,
): Promise<PendingTrade> {
  const { gamePlayerId, symbol, direction, quantity, reservedPrice, openOrderLimit } = params;
  const { gamePlayers, portfolios, trades } = schema;

  assertTradableSymbol(symbol);

  const cost = quantity * reservedPrice;
  const reservedCash = direction === 'buy' ? cost : null;

  // Every read the reservation depends on happens inside the transaction, and
  // every write is relative and carries its own guard predicate — so a
  // concurrent order for the same player can neither be validated against a
  // stale balance nor have its reservation overwritten by this one.
  return db.transaction(async (tx) => {
    await assertOpenOrderCapacity(tx, gamePlayerId, 1, openOrderLimit);

    const [player] = await tx
      .select({ cashBalance: gamePlayers.cashBalance })
      .from(gamePlayers)
      .where(eq(gamePlayers.id, gamePlayerId))
      .limit(1);
    if (!player) throw new Error(`GamePlayer not found: ${gamePlayerId}`);

    if (direction === 'buy') {
      validateBuy(Number(player.cashBalance), reservedPrice, quantity);
      const deducted = await tx
        .update(gamePlayers)
        .set({ cashBalance: sql`${gamePlayers.cashBalance} - ${cost}` })
        .where(and(eq(gamePlayers.id, gamePlayerId), gte(gamePlayers.cashBalance, cost)))
        .returning({ id: gamePlayers.id });
      if (deducted.length === 0) {
        throw new TradeError('INSUFFICIENT_FUNDS', 'Insufficient cash balance for this purchase');
      }
    } else {
      const [holding] = await tx
        .select({ quantity: portfolios.quantity })
        .from(portfolios)
        .where(and(eq(portfolios.gamePlayerId, gamePlayerId), eq(portfolios.symbol, symbol)))
        .limit(1);
      validateSell(holding?.quantity ?? 0, quantity);
      const [remaining] = await tx
        .update(portfolios)
        .set({ quantity: sql`${portfolios.quantity} - ${quantity}` })
        .where(
          and(
            eq(portfolios.gamePlayerId, gamePlayerId),
            eq(portfolios.symbol, symbol),
            gte(portfolios.quantity, quantity),
          ),
        )
        .returning({ id: portfolios.id, quantity: portfolios.quantity });
      if (!remaining) {
        throw new TradeError('INSUFFICIENT_SHARES', 'Insufficient shares for this sale');
      }
      if (remaining.quantity === 0) {
        await tx.delete(portfolios).where(eq(portfolios.id, remaining.id));
      }
    }

    const [row] = await tx
      .insert(trades)
      .values({
        gamePlayerId,
        symbol,
        direction,
        quantity,
        status: 'pending',
        reservedPrice,
        reservedCash,
      })
      .returning();
    if (!row) throw new Error('Failed to insert pending trade');
    return rowToPending(row);
  });
}

/** A pending trade was not found, or was not owned by the caller. */
export class PendingTradeNotFoundError extends Error {
  constructor() {
    super('Pending trade not found');
    this.name = 'PendingTradeNotFoundError';
  }
}

/**
 * Lists pending trades for a player in the order they were placed (oldest first).
 */
export async function listPendingTrades(
  db: Db,
  gamePlayerId: string,
): Promise<PendingTrade[]> {
  const { trades } = schema;
  const rows = await db
    .select()
    .from(trades)
    .where(and(eq(trades.gamePlayerId, gamePlayerId), eq(trades.status, 'pending')));
  return rows
    .sort((a, b) => a.placedAt.localeCompare(b.placedAt))
    .map(rowToPending);
}

/**
 * Cancels a pending trade and reverses its reservation: refunds cash for a buy
 * or restores the share count for a sell. The row is kept with
 * `status='cancelled'`, `cancelledAt` and `cancelReason` (`reason`) set so the
 * lifecycle is auditable.
 *
 * @throws {PendingTradeNotFoundError} if no pending row matches the (gamePlayerId, id)
 *   pair, or if the row stopped being pending before this call could claim it.
 */
export async function cancelPendingTrade(
  db: Db,
  gamePlayerId: string,
  pendingId: string,
  reason = 'USER_CANCELLED',
): Promise<void> {
  const { gamePlayers, portfolios, trades } = schema;

  await db.transaction(async (tx) => {
    // Ownership and status are read inside the transaction, and the terminal
    // flip repeats the `pending` predicate — so a second cancel (or the
    // settlement worker) racing this one refunds nothing rather than twice.
    const [row] = await tx
      .select()
      .from(trades)
      .where(
        and(
          eq(trades.id, pendingId),
          eq(trades.gamePlayerId, gamePlayerId),
          eq(trades.status, 'pending'),
        ),
      )
      .limit(1);
    if (!row) throw new PendingTradeNotFoundError();

    if (row.direction === 'buy') {
      const refund = Number(row.reservedCash ?? 0);
      await tx
        .update(gamePlayers)
        .set({ cashBalance: sql`${gamePlayers.cashBalance} + ${refund}` })
        .where(eq(gamePlayers.id, gamePlayerId));
    } else {
      const restored = await tx
        .update(portfolios)
        .set({ quantity: sql`${portfolios.quantity} + ${row.quantity}` })
        .where(and(eq(portfolios.gamePlayerId, gamePlayerId), eq(portfolios.symbol, row.symbol)))
        .returning({ id: portfolios.id });
      if (restored.length === 0) {
        // No row left because the sell took the holding to zero. Recreate it
        // using the row's reservedPrice as the cost basis — the only price we
        // have on hand for the lot that was reserved.
        await tx.insert(portfolios).values({
          gamePlayerId,
          symbol: row.symbol,
          quantity: row.quantity,
          avgCostBasis: Number(row.reservedPrice ?? 0),
        });
      }
    }

    const flipped = await tx
      .update(trades)
      .set({ status: 'cancelled', cancelledAt: new Date().toISOString(), cancelReason: reason })
      .where(and(eq(trades.id, pendingId), eq(trades.status, 'pending')))
      .returning({ id: trades.id });
    if (flipped.length === 0) throw new PendingTradeNotFoundError();
  });
}

/** Outcome of a single pending-trade settlement attempt. */
export type SettleOutcome =
  | { kind: 'executed'; trade: Trade; result: ExecuteTradeResult }
  | { kind: 'cancelled'; pendingId: string; reason: string }
  /** The fill threw something unexpected; the order is still pending and will be retried. */
  | { kind: 'failed'; pendingId: string; error: unknown };

/**
 * Settles every pending trade whose game is still active: fetches a fresh quote
 * per row and fills it through {@link fillOpenOrder}, the same path a triggered
 * limit or stop takes. A buy whose live cost has risen past what the player's
 * cash plus its reservation can cover is cancelled and the reservation refunded.
 *
 * Rows in games that have ended are left untouched — filling them would let a
 * player trade past the competition deadline, which the request path already
 * refuses with `GAME_NOT_ACTIVE`.
 *
 * One row never blocks another: a quote failure leaves that row pending for the
 * next tick, and an unexpected error is returned as a `failed` outcome for the
 * caller to report.
 */
export async function settlePendingTrades(
  db: Db,
  provider: StockProvider,
): Promise<SettleOutcome[]> {
  const { games, gamePlayers, trades } = schema;

  const pendings = await db
    .select({ row: trades })
    .from(trades)
    .innerJoin(gamePlayers, eq(trades.gamePlayerId, gamePlayers.id))
    .innerJoin(games, eq(gamePlayers.gameId, games.id))
    .where(and(eq(trades.status, 'pending'), eq(games.status, 'active')));

  const outcomes: SettleOutcome[] = [];

  for (const { row } of pendings) {
    let price: number;
    try {
      price = (await provider.getQuote(row.symbol)).price;
    } catch {
      // Skip — leave pending; next tick will retry.
      continue;
    }

    try {
      // The quote above is a network round-trip, so the order may have been
      // cancelled since `row` was read. The fill flips the row under a
      // "still open" predicate inside its transaction and rolls everything
      // back when that fails, so a cancelled order is never settled.
      const result = await fillOpenOrder(db, row, price);
      outcomes.push({ kind: 'executed', trade: result.trade, result });
    } catch (err) {
      if (err instanceof TradeError && err.code === 'ORDER_NOT_WORKING') continue;
      if (err instanceof TradeError && err.code === 'INSUFFICIENT_FUNDS') {
        const reason = 'INSUFFICIENT_FUNDS_AT_SETTLE';
        try {
          await cancelPendingTrade(db, row.gamePlayerId, row.id, reason);
          outcomes.push({ kind: 'cancelled', pendingId: row.id, reason });
        } catch (cancelErr) {
          // Gone already: a cancel or another settle got there first.
          if (!(cancelErr instanceof PendingTradeNotFoundError)) {
            outcomes.push({ kind: 'failed', pendingId: row.id, error: cancelErr });
          }
        }
        continue;
      }
      outcomes.push({ kind: 'failed', pendingId: row.id, error: err });
    }
  }

  return outcomes;
}
