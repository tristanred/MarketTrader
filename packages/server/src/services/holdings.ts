import { and, eq, gte, sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import { TradeError } from '../providers/index.js';
import { onPositionOpened } from './position-high-water.js';

/**
 * A transaction handle. Every write in this module takes one: a holding only
 * ever changes together with the order, trade or cash movement that explains it.
 */
export type HoldingsTx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** The (player, symbol) pair that identifies one holding. */
export interface PositionRef {
  gamePlayerId: string;
  symbol: string;
}

/** What a sell took its shares from, read from the row the sell itself updated. */
export interface SoldShares {
  /** Average cost of the shares sold. */
  avgCostBasis: number;
  /** When the position was opened; null on rows that predate the column. */
  openedAt: string | null;
  /** Shares still owned after the sell. 0 means the position is closed and its row gone. */
  remainingQuantity: number;
}

/**
 * A holding does not carry the reservation an open sell order says it made:
 * `reserved_quantity` and the order book have diverged. Never raised for
 * ordinary races (those surface as "order no longer open"); this is corrupt
 * state and must be looked at, so nothing here clamps or repairs it.
 */
export class HoldingInvariantError extends Error {
  constructor(position: PositionRef, operation: string, quantity: number) {
    super(
      `holding ${position.symbol} of game player ${position.gamePlayerId}: cannot ${operation} ${quantity} share(s); its reserved quantity does not cover them`,
    );
    this.name = 'HoldingInvariantError';
  }
}

function positionFilter(position: PositionRef) {
  const { portfolios } = schema;
  return and(eq(portfolios.gamePlayerId, position.gamePlayerId), eq(portfolios.symbol, position.symbol));
}

/** Shares the player can still sell or commit to a new order: owned minus those open sells hold. */
export async function availableShares(db: Db | HoldingsTx, position: PositionRef): Promise<number> {
  const { portfolios } = schema;
  const [row] = await db
    .select({ quantity: portfolios.quantity, reservedQuantity: portfolios.reservedQuantity })
    .from(portfolios)
    .where(positionFilter(position))
    .limit(1);
  return row ? row.quantity - row.reservedQuantity : 0;
}

/**
 * Commits `quantity` of a holding's shares to a new open sell order. The shares
 * stay in the holding; they stop being available.
 *
 * @throws {TradeError} `INSUFFICIENT_SHARES` (with `message`) when fewer are available.
 */
export async function reserveShares(
  tx: HoldingsTx,
  position: PositionRef,
  quantity: number,
  message = 'Insufficient shares for this sale',
): Promise<void> {
  const { portfolios } = schema;
  const reserved = await tx
    .update(portfolios)
    .set({ reservedQuantity: sql`${portfolios.reservedQuantity} + ${quantity}` })
    .where(and(positionFilter(position), gte(sql`${portfolios.quantity} - ${portfolios.reservedQuantity}`, quantity)))
    .returning({ id: portfolios.id });
  if (reserved.length === 0) throw new TradeError('INSUFFICIENT_SHARES', message);
}

/**
 * Gives back the shares an open sell order had committed, when it is cancelled
 * or expires. The caller must hold the order open in the same transaction.
 *
 * @throws {HoldingInvariantError} when the holding does not reserve that many.
 */
export async function releaseShares(tx: HoldingsTx, position: PositionRef, quantity: number): Promise<void> {
  const { portfolios } = schema;
  const released = await tx
    .update(portfolios)
    .set({ reservedQuantity: sql`${portfolios.reservedQuantity} - ${quantity}` })
    .where(and(positionFilter(position), gte(portfolios.reservedQuantity, quantity)))
    .returning({ id: portfolios.id });
  if (released.length === 0) throw new HoldingInvariantError(position, 'release', quantity);
}

/**
 * Sells shares an open order had already committed: they leave both the owned
 * and the reserved count. Closes the position when none are left.
 *
 * @throws {HoldingInvariantError} when the holding does not reserve that many.
 */
export async function sellReservedShares(
  tx: HoldingsTx,
  position: PositionRef,
  quantity: number,
): Promise<SoldShares> {
  const { portfolios } = schema;
  const [row] = await tx
    .update(portfolios)
    .set({
      quantity: sql`${portfolios.quantity} - ${quantity}`,
      reservedQuantity: sql`${portfolios.reservedQuantity} - ${quantity}`,
    })
    .where(and(positionFilter(position), gte(portfolios.quantity, quantity), gte(portfolios.reservedQuantity, quantity)))
    .returning(soldColumns());
  if (!row) throw new HoldingInvariantError(position, 'sell reserved', quantity);
  return closeIfEmpty(tx, row);
}

/**
 * Sells shares no order holds: an immediate sell, or a bracket take-profit /
 * stop-loss leg, which reserves nothing. Closes the position when none are left.
 *
 * @throws {TradeError} `INSUFFICIENT_SHARES` (with `message`) when fewer are available.
 */
export async function sellAvailableShares(
  tx: HoldingsTx,
  position: PositionRef,
  quantity: number,
  message = 'Insufficient shares for this sale',
): Promise<SoldShares> {
  const { portfolios } = schema;
  const [row] = await tx
    .update(portfolios)
    .set({ quantity: sql`${portfolios.quantity} - ${quantity}` })
    .where(and(positionFilter(position), gte(sql`${portfolios.quantity} - ${portfolios.reservedQuantity}`, quantity)))
    .returning(soldColumns());
  if (!row) throw new TradeError('INSUFFICIENT_SHARES', message);
  return closeIfEmpty(tx, row);
}

/**
 * Adds bought shares to a holding at `costPerShare`, folding them into its
 * weighted-average cost. Opens the position — row, open date and marks — when
 * the player holds none. Returns whether it did.
 */
export async function addShares(
  tx: HoldingsTx,
  position: PositionRef,
  quantity: number,
  costPerShare: number,
  openedAt: string,
): Promise<{ opened: boolean }> {
  const { portfolios } = schema;
  // Written from the row's own values, not from a prior read: a sell that
  // commits between a read and this write would otherwise be overwritten,
  // minting the shares it sold.
  const added = await tx
    .update(portfolios)
    .set({
      quantity: sql`${portfolios.quantity} + ${quantity}`,
      avgCostBasis: sql`(${portfolios.quantity} * ${portfolios.avgCostBasis} + ${quantity * costPerShare}) / (${portfolios.quantity} + ${quantity})`,
    })
    .where(positionFilter(position))
    .returning({ id: portfolios.id });
  if (added.length > 0) return { opened: false };

  // A concurrent buy that inserted first makes this lose on
  // unique(gamePlayerId, symbol) and roll back, rather than open a second row.
  await tx.insert(portfolios).values({ ...position, quantity, avgCostBasis: costPerShare, openedAt });
  await onPositionOpened(tx as unknown as Db, {
    ...position,
    openedAt,
    currentPrice: costPerShare,
    quantity,
    avgCostBasis: costPerShare,
  });
  return { opened: true };
}

function soldColumns() {
  const { portfolios } = schema;
  return {
    id: portfolios.id,
    quantity: portfolios.quantity,
    avgCostBasis: portfolios.avgCostBasis,
    openedAt: portfolios.openedAt,
  };
}

/** The one place a holdings row is deleted: when a sell leaves no shares owned. */
async function closeIfEmpty(
  tx: HoldingsTx,
  row: { id: string; quantity: number; avgCostBasis: number; openedAt: string | null },
): Promise<SoldShares> {
  if (row.quantity === 0) {
    await tx.delete(schema.portfolios).where(eq(schema.portfolios.id, row.id));
  }
  return {
    avgCostBasis: Number(row.avgCostBasis),
    openedAt: row.openedAt,
    remainingQuantity: row.quantity,
  };
}
