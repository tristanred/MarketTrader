import { and, eq, inArray, type SQL } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';

/**
 * `trades.status` values of an order that is still open: `working` (resting
 * limit/stop/bracket) and `pending` (market order queued while the market is
 * closed). Both hold a reservation and are re-quoted every worker tick.
 */
export const OPEN_ORDER_STATUSES = ['working', 'pending'] as const;

/** One of {@link OPEN_ORDER_STATUSES}. */
export type OpenOrderStatus = (typeof OPEN_ORDER_STATUSES)[number];

/** Where-clause condition: the `trades` row is an open order. */
export function orderIsOpen(): SQL {
  return inArray(schema.trades.status, [...OPEN_ORDER_STATUSES]);
}

/** True when `status` is one of {@link OPEN_ORDER_STATUSES}. */
export function isOpenOrderStatus(status: string): status is OpenOrderStatus {
  return (OPEN_ORDER_STATUSES as readonly string[]).includes(status);
}

/**
 * Distinct symbols with at least one open order in an active game. The price
 * poller quotes them so stops and limits are evaluated while their owner is offline.
 */
export async function getOpenOrderSymbols(db: Pick<Db, 'selectDistinct'>): Promise<string[]> {
  const { games, gamePlayers, trades } = schema;
  const rows = await db
    .selectDistinct({ symbol: trades.symbol })
    .from(trades)
    .innerJoin(gamePlayers, eq(trades.gamePlayerId, gamePlayers.id))
    .innerJoin(games, eq(gamePlayers.gameId, games.id))
    .where(and(eq(games.status, 'active'), orderIsOpen()));
  return rows.map((r) => r.symbol);
}
