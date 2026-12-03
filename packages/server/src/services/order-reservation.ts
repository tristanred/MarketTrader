import { eq, isNull, or, type SQL } from 'drizzle-orm';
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

/** {@link holdsOwnReservation} as a Drizzle `where` fragment over `trades`. */
export function holdsOwnReservationFilter(): SQL {
  // `or()` is typed `SQL | undefined` only for the zero-argument call.
  return or(isNull(schema.trades.parentTradeId), eq(schema.trades.bracketRole, 'entry')) as SQL;
}
