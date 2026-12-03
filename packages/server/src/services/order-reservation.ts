import { and, eq, gt, inArray } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import type { HoldingsTx } from './holdings.js';

/** The two `trades` columns that decide whether an open order took anything at placement. */
export interface ReservationKeyed {
  parentTradeId: string | null;
  bracketRole: string | null;
}

/**
 * True when an open order set something aside at placement: cash taken out of
 * the balance for a buy, shares counted in the holding's `reservedQuantity` for
 * a sell. Bracket take-profit/stop-loss legs did not — only the entry reserves.
 */
export function holdsOwnReservation(row: ReservationKeyed): boolean {
  return row.parentTradeId == null || row.bracketRole === 'entry';
}

/**
 * Whether an order is still `pending` or `working`. Read inside the transaction
 * that failed to move the order's reservation, it tells a lost race (a fill or
 * cancel got there first) apart from a holding that never carried it.
 */
export async function isOrderOpen(tx: Db | HoldingsTx, tradeId: string): Promise<boolean> {
  const { trades } = schema;
  const [row] = await tx
    .select({ id: trades.id })
    .from(trades)
    .where(and(eq(trades.id, tradeId), inArray(trades.status, ['pending', 'working'])))
    .limit(1);
  return row != null;
}

/** One (player, symbol) whose `portfolios.reserved_quantity` disagrees with its open sell orders. */
export interface ReservationDrift {
  gamePlayerId: string;
  symbol: string;
  /** What the holdings row says is committed to open sells (0 when there is no row). */
  reservedQuantity: number;
  /** Σ quantity of the open sells that {@link holdsOwnReservation}. */
  openSellQuantity: number;
}

/**
 * Checks the reservation invariant over the whole database: every holding's
 * `reservedQuantity` equals the shares its open (`pending`/`working`) reserving
 * sells ask for. Returns the positions where it does not; empty means it holds.
 */
export async function findReservationDrift(db: Db): Promise<ReservationDrift[]> {
  const { portfolios, trades } = schema;
  const key = (gamePlayerId: string, symbol: string) => `${gamePlayerId}\u0000${symbol}`;

  const openSells = await db
    .select({
      gamePlayerId: trades.gamePlayerId,
      symbol: trades.symbol,
      quantity: trades.quantity,
      parentTradeId: trades.parentTradeId,
      bracketRole: trades.bracketRole,
    })
    .from(trades)
    .where(and(inArray(trades.status, ['pending', 'working']), eq(trades.direction, 'sell')));

  const positions = new Map<string, ReservationDrift>();
  for (const order of openSells) {
    if (!holdsOwnReservation(order)) continue;
    const k = key(order.gamePlayerId, order.symbol);
    const entry = positions.get(k) ?? {
      gamePlayerId: order.gamePlayerId,
      symbol: order.symbol,
      reservedQuantity: 0,
      openSellQuantity: 0,
    };
    entry.openSellQuantity += order.quantity;
    positions.set(k, entry);
  }

  const reserving = await db
    .select({
      gamePlayerId: portfolios.gamePlayerId,
      symbol: portfolios.symbol,
      reservedQuantity: portfolios.reservedQuantity,
    })
    .from(portfolios)
    .where(gt(portfolios.reservedQuantity, 0));
  for (const row of reserving) {
    const k = key(row.gamePlayerId, row.symbol);
    const entry = positions.get(k) ?? { ...row, reservedQuantity: 0, openSellQuantity: 0 };
    entry.reservedQuantity = row.reservedQuantity;
    positions.set(k, entry);
  }

  return [...positions.values()].filter((p) => p.reservedQuantity !== p.openSellQuantity);
}
