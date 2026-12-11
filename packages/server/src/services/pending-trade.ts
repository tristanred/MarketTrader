import { eq, and, gte, sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import type { PendingTrade, TradeDirection } from '@markettrader/shared';
import { TradeError } from '../providers/index.js';
import { validateBuy, validateSell } from './trade.js';
import { assertTradableSymbol } from './symbol.js';
import type { ResolvedLimit } from '../limits/resolver.js';
import { assertOpenOrderCapacity } from '../limits/quota-counts.js';
import { availableShares, reserveShares } from './holdings.js';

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
 * For a sell, reserves the shares on the holding so they can't be sold twice;
 * they stay in the holding until the order fills. The lock is released by
 * by {@link cancelOpenOrder} or by the fill in {@link sweepOpenOrders}.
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
  const { gamePlayers, trades } = schema;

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
      validateSell(await availableShares(tx, { gamePlayerId, symbol }), quantity);
      await reserveShares(tx, { gamePlayerId, symbol }, quantity);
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
