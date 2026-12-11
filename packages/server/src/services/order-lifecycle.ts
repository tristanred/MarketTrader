import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import { holdsOwnReservation, isOrderOpen } from './order-reservation.js';
import { HoldingInvariantError, releaseShares, type HoldingsTx } from './holdings.js';
import { orderIsOpen, type OpenOrderStatus } from './open-order.js';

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
  /** Match only an order in this stage; any open order when omitted. */
  status?: OpenOrderStatus;
}

/**
 * Cancels one open order and gives back what it holds: a buy's reserved cash,
 * a sell's reserved shares (bracket take-profit/stop-loss legs hold neither).
 * Cancelling a bracket entry cancels its legs too (`PARENT_CANCELLED`). One
 * transaction; the flip is guarded on the row still being open.
 *
 * @returns every cancelled id, the order's first.
 * @throws {OpenOrderNotFoundError} when no matching open order exists or a fill or cancel won the race.
 * @throws {HoldingInvariantError} when a sell's shares are not reserved on its holding.
 */
export async function cancelOpenOrder(
  db: Db,
  input: CancelOpenOrderInput,
): Promise<{ cancelledIds: string[] }> {
  const { trades } = schema;
  const { gamePlayerId, tradeId, reason, status } = input;

  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(trades)
      .where(
        and(
          eq(trades.id, tradeId),
          eq(trades.gamePlayerId, gamePlayerId),
          status ? eq(trades.status, status) : orderIsOpen(),
        ),
      )
      .limit(1);
    if (!row) throw new OpenOrderNotFoundError();

    await releaseReservation(tx, row);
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

/**
 * Refunds a buy's reserved cash or releases a sell's reserved shares. A bracket
 * leg reserved nothing at placement ({@link holdsOwnReservation}), so it has
 * nothing to give back — gating on the parent's status instead would release
 * what the row never took.
 */
async function releaseReservation(tx: HoldingsTx, row: TradeRow): Promise<void> {
  if (!holdsOwnReservation(row)) return;
  const { gamePlayers } = schema;

  if (row.direction === 'buy') {
    if (row.reservedCash == null) return;
    const refund = Number(row.reservedCash);
    await tx
      .update(gamePlayers)
      .set({ cashBalance: sql`${gamePlayers.cashBalance} + ${refund}` })
      .where(eq(gamePlayers.id, row.gamePlayerId));
    return;
  }

  try {
    await releaseShares(tx, { gamePlayerId: row.gamePlayerId, symbol: row.symbol }, row.quantity);
  } catch (err) {
    // A fill that committed first has already sold these shares; that is the
    // ordinary lost race, not a broken holding.
    if (err instanceof HoldingInvariantError && !(await isOrderOpen(tx, row.id))) {
      throw new OpenOrderNotFoundError();
    }
    throw err;
  }
}

/**
 * Cancels every open order in a game with `reason`. An order filled or
 * cancelled since the list was read is skipped; any other failure is thrown.
 *
 * @returns how many cancels succeeded (`cancelled`) out of the open orders read (`considered`).
 */
export async function cancelOpenOrdersInGame(
  db: Db,
  gameId: string,
  reason: string,
): Promise<{ cancelled: number; considered: number }> {
  const { gamePlayers, trades } = schema;
  const open = await db
    .select({ id: trades.id, gamePlayerId: trades.gamePlayerId })
    .from(trades)
    .innerJoin(gamePlayers, eq(trades.gamePlayerId, gamePlayers.id))
    .where(and(eq(gamePlayers.gameId, gameId), orderIsOpen()));

  let cancelled = 0;
  for (const row of open) {
    try {
      await cancelOpenOrder(db, { gamePlayerId: row.gamePlayerId, tradeId: row.id, reason });
      cancelled++;
    } catch (err) {
      if (!(err instanceof OpenOrderNotFoundError)) throw err;
    }
  }
  return { cancelled, considered: open.length };
}

/**
 * Cancels every open order whose `expiresAt` is in the past (`TIF_EXPIRED`),
 * releasing what it holds. An order that cannot be cancelled is returned in
 * `failures` and does not stop the others from expiring.
 */
export async function expireDayOrders(
  db: Db,
  now = new Date().toISOString(),
): Promise<{ cancelledIds: string[]; failures: Array<{ tradeId: string; error: unknown }> }> {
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

  const cancelledIds: string[] = [];
  const failures: Array<{ tradeId: string; error: unknown }> = [];
  for (const row of expired) {
    try {
      const result = await cancelOpenOrder(db, {
        gamePlayerId: row.gamePlayerId,
        tradeId: row.id,
        reason: 'TIF_EXPIRED',
      });
      cancelledIds.push(...result.cancelledIds);
    } catch (err) {
      if (err instanceof OpenOrderNotFoundError) continue;
      failures.push({ tradeId: row.id, error: err });
    }
  }
  return { cancelledIds, failures };
}
