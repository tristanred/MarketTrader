import { and, eq, gt, inArray, isNull, or, type SQL } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';

/** The two `trades` columns that decide whether an open order took anything at placement. */
export interface ReservationKeyed {
  parentTradeId: string | null;
  bracketRole: string | null;
}

/**
 * True when an open order moved cash or shares out of the player's balances at
 * placement. Bracket take-profit/stop-loss legs did not — only the entry
 * reserves — so their shares are still in `portfolios` (or not bought yet).
 */
export function holdsOwnReservation(row: ReservationKeyed): boolean {
  return row.parentTradeId == null || row.bracketRole === 'entry';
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

/** {@link holdsOwnReservation} as a Drizzle `where` fragment over `trades`. */
export function holdsOwnReservationFilter(): SQL {
  // `or()` is typed `SQL | undefined` only for the zero-argument call.
  return or(isNull(schema.trades.parentTradeId), eq(schema.trades.bracketRole, 'entry')) as SQL;
}
