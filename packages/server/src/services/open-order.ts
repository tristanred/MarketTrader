import { and, eq, inArray, ne, type SQL } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import type { HoldingsTx } from './holdings.js';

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

/**
 * One-cancels-other: cancels the open legs of bracket `parentTradeId` other
 * than `filledLegId` (`OCO_SIBLING_FILLED`). Legs reserve nothing at
 * placement, so there is nothing to release. Call it inside the fill's
 * transaction, after the filled leg's own flip.
 *
 * @returns the cancelled ids.
 */
export async function cancelOcoSiblings(
  tx: HoldingsTx,
  parentTradeId: string,
  filledLegId: string,
): Promise<string[]> {
  const { trades } = schema;
  const cancelled = await tx
    .update(trades)
    .set({ status: 'cancelled', cancelledAt: new Date().toISOString(), cancelReason: 'OCO_SIBLING_FILLED' })
    .where(and(eq(trades.parentTradeId, parentTradeId), ne(trades.id, filledLegId), orderIsOpen()))
    .returning({ id: trades.id });
  return cancelled.map((c) => c.id);
}
