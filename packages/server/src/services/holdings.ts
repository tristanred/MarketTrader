import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import { TradeError } from '../providers/index.js';
import { deleteMarksOf, getMarks, onPositionClosed, onPositionOpened } from './position-high-water.js';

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

/** The holding shares were taken from, read from the row the removal itself updated. */
export interface RemovedShares {
  /** Average cost of the shares removed. */
  avgCostBasis: number;
  /** When the position was opened; null on rows that predate the column. */
  openedAt: string | null;
  /** Shares still owned afterwards. 0 means the position is closed and its row gone. */
  remainingQuantity: number;
  /**
   * Worst unrealized P&L (fraction of cost) the position recorded while held;
   * null when it has no marks. Read here because a position that closes takes
   * its marks with it.
   */
  troughPnlPct: number | null;
}

/** A player's holdings cannot all be deleted: open sell orders hold shares of some. */
export class SharesReservedError extends Error {
  constructor(readonly reserved: Array<{ symbol: string; reservedQuantity: number }>) {
    super(`open sell orders hold shares of ${reserved.map((r) => r.symbol).join(', ')}`);
    this.name = 'SharesReservedError';
  }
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

/** One executed trade of a position, its price already a number. */
export interface ReplayTrade {
  id: string;
  direction: string;
  quantity: number;
  price: number;
  executedAt: string;
  placedAt: string;
}

/** A position as its executed trades rebuild it; quantity 0 means closed. */
export interface ReplayedPosition {
  quantity: number;
  avgCostBasis: number;
  openedAt: string | null;
}

/** A replayed sell took more shares than the trades before it leave. */
export class ReplayOversellError extends Error {
  constructor(
    readonly tradeId: string,
    readonly sold: number,
    readonly held: number,
  ) {
    super(`trade ${tradeId} sold ${sold} when the executed trades before it leave ${held}`);
    this.name = 'ReplayOversellError';
  }
}

/**
 * Rebuilds a position from its executed trades in fill order, with the same
 * weighted average {@link addShares} writes for a buy.
 *
 * @throws {ReplayOversellError} when a sell takes more than the trades before it leave.
 */
export function replayPosition(executed: readonly ReplayTrade[]): ReplayedPosition {
  const ordered = [...executed].sort(
    (a, b) =>
      a.executedAt.localeCompare(b.executedAt) || a.placedAt.localeCompare(b.placedAt) || a.id.localeCompare(b.id),
  );
  let quantity = 0;
  let avgCostBasis = 0;
  let openedAt: string | null = null;
  for (const t of ordered) {
    if (t.direction === 'buy') {
      avgCostBasis = quantity === 0 ? t.price : (quantity * avgCostBasis + t.quantity * t.price) / (quantity + t.quantity);
      if (quantity === 0) openedAt = t.executedAt;
      quantity += t.quantity;
    } else {
      if (t.quantity > quantity) throw new ReplayOversellError(t.id, t.quantity, quantity);
      quantity -= t.quantity;
      if (quantity === 0) {
        avgCostBasis = 0;
        openedAt = null;
      }
    }
  }
  return { quantity, avgCostBasis, openedAt };
}

/**
 * A holding is not what its executed trades replay to — shares an admin
 * granted or removed, or a cost basis an older model wrote — so a change to
 * one of those trades cannot be carried into it. Reported, never guessed at.
 */
export class HoldingHistoryMismatchError extends Error {
  constructor(position: PositionRef, detail: string) {
    super(`holding ${position.symbol} of game player ${position.gamePlayerId} does not match its trade history: ${detail}`);
    this.name = 'HoldingHistoryMismatchError';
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
 * Takes out shares an open order had already committed, when it fills: they
 * leave both the owned and the reserved count. Closes the position when none
 * are left.
 *
 * @throws {HoldingInvariantError} when the holding does not reserve that many.
 */
export async function removeReservedShares(
  tx: HoldingsTx,
  position: PositionRef,
  quantity: number,
): Promise<RemovedShares> {
  const { portfolios } = schema;
  const [row] = await tx
    .update(portfolios)
    .set({
      quantity: sql`${portfolios.quantity} - ${quantity}`,
      reservedQuantity: sql`${portfolios.reservedQuantity} - ${quantity}`,
    })
    .where(and(positionFilter(position), gte(portfolios.quantity, quantity), gte(portfolios.reservedQuantity, quantity)))
    .returning(removedColumns());
  if (!row) throw new HoldingInvariantError(position, 'remove reserved', quantity);
  return closeIfEmpty(tx, position, row);
}

/**
 * Takes out shares no order holds: an immediate sell, a bracket take-profit /
 * stop-loss leg (which reserves nothing), or an admin correction. Closes the
 * position when none are left.
 *
 * @throws {TradeError} `INSUFFICIENT_SHARES` (with `message`) when fewer are available.
 */
export async function removeAvailableShares(
  tx: HoldingsTx,
  position: PositionRef,
  quantity: number,
  message = 'Insufficient shares for this sale',
): Promise<RemovedShares> {
  const { portfolios } = schema;
  const [row] = await tx
    .update(portfolios)
    .set({ quantity: sql`${portfolios.quantity} - ${quantity}` })
    .where(and(positionFilter(position), gte(sql`${portfolios.quantity} - ${portfolios.reservedQuantity}`, quantity)))
    .returning(removedColumns());
  if (!row) throw new TradeError('INSUFFICIENT_SHARES', message);
  return closeIfEmpty(tx, position, row);
}

/**
 * Adds shares to a holding at `costPerShare`, folding them into its
 * weighted-average cost. Opens the position — row, open date and marks — when
 * the player holds none. Returns whether it did.
 *
 * `keepAverage` leaves an existing holding's average cost as it is (shares
 * handed back rather than bought); a position it has to open still starts at
 * `costPerShare`.
 */
export async function addShares(
  tx: HoldingsTx,
  position: PositionRef,
  quantity: number,
  costPerShare: number,
  openedAt: string,
  options: { keepAverage?: boolean } = {},
): Promise<{ opened: boolean }> {
  const { portfolios } = schema;
  // Written from the row's own values, not from a prior read: a sell that
  // commits between a read and this write would otherwise be overwritten,
  // minting the shares it sold.
  const added = await tx
    .update(portfolios)
    .set({
      quantity: sql`${portfolios.quantity} + ${quantity}`,
      ...(options.keepAverage
        ? {}
        : {
            avgCostBasis: sql`(${portfolios.quantity} * ${portfolios.avgCostBasis} + ${quantity * costPerShare}) / (${portfolios.quantity} + ${quantity})`,
          }),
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

// Postgres stores average cost to the cent; SQLite's replay is exact.
const COST_TOLERANCE = 0.01;

/**
 * Re-derives a holding's average cost for an admin edit of one executed buy's
 * price: replays the position's executed trades with `newPrice` and writes the
 * result, guarded on the row it checked. Call it before the trade row's price
 * is written, so the replay still sees the old one.
 *
 * @returns false when the holding changed under the call (a lost race); true otherwise,
 *   including when the history leaves no shares and there is nothing to re-derive.
 * @throws {HoldingHistoryMismatchError} when the stored holding is not what the trades
 *   replay to before the edit; nothing is written.
 */
export async function repriceBuyInHolding(
  tx: HoldingsTx,
  position: PositionRef,
  tradeId: string,
  newPrice: number,
): Promise<boolean> {
  const { portfolios, trades } = schema;
  const rows = await tx
    .select({
      id: trades.id,
      direction: trades.direction,
      quantity: trades.quantity,
      price: trades.price,
      executedAt: trades.executedAt,
      placedAt: trades.placedAt,
    })
    .from(trades)
    .where(and(eq(trades.gamePlayerId, position.gamePlayerId), eq(trades.symbol, position.symbol), eq(trades.status, 'executed')));
  const executed: ReplayTrade[] = [];
  for (const t of rows) {
    if (t.price == null || t.executedAt == null) {
      throw new HoldingHistoryMismatchError(position, `executed trade ${t.id} has no price or fill time`);
    }
    executed.push({
      id: t.id,
      direction: t.direction,
      quantity: t.quantity,
      placedAt: t.placedAt,
      executedAt: t.executedAt,
      price: Number(t.price),
    });
  }
  const replay = (trades: readonly ReplayTrade[]): ReplayedPosition => {
    try {
      return replayPosition(trades);
    } catch (err) {
      if (err instanceof ReplayOversellError) throw new HoldingHistoryMismatchError(position, err.message);
      throw err;
    }
  };

  const before = replay(executed);
  const [row] = await tx
    .select({ quantity: portfolios.quantity, avgCostBasis: portfolios.avgCostBasis })
    .from(portfolios)
    .where(positionFilter(position))
    .limit(1);
  const storedQuantity = row?.quantity ?? 0;
  if (before.quantity !== storedQuantity) {
    throw new HoldingHistoryMismatchError(position, `trades leave ${before.quantity} share(s), the holding has ${storedQuantity}`);
  }
  if (!row) return true;
  const storedCost = Number(row.avgCostBasis);
  if (Math.abs(before.avgCostBasis - storedCost) > COST_TOLERANCE) {
    throw new HoldingHistoryMismatchError(position, `trades average ${before.avgCostBasis}, the holding ${storedCost}`);
  }

  const after = replay(executed.map((t) => (t.id === tradeId ? { ...t, price: newPrice } : t)));
  const updated = await tx
    .update(portfolios)
    .set({ avgCostBasis: after.avgCostBasis })
    .where(
      and(positionFilter(position), eq(portfolios.quantity, row.quantity), eq(portfolios.avgCostBasis, row.avgCostBasis)),
    )
    .returning({ id: portfolios.id });
  return updated.length > 0;
}

/**
 * Deletes every holding of one player, for an admin wipe. Their open orders
 * are left alone, so it refuses while any of them holds shares.
 *
 * @throws {SharesReservedError} naming the holdings open sell orders hold; nothing is deleted.
 */
export async function wipeHoldings(tx: HoldingsTx, gamePlayerId: string): Promise<number> {
  const { portfolios } = schema;
  // The guard is on the delete itself, so a holding an order reserves can
  // never be removed; whatever is left afterwards is what blocks the wipe, and
  // throwing rolls the deletes back.
  const deleted = await tx
    .delete(portfolios)
    .where(and(eq(portfolios.gamePlayerId, gamePlayerId), eq(portfolios.reservedQuantity, 0)))
    .returning({ id: portfolios.id });
  const left = await tx
    .select({ symbol: portfolios.symbol, reservedQuantity: portfolios.reservedQuantity })
    .from(portfolios)
    .where(eq(portfolios.gamePlayerId, gamePlayerId));
  if (left.length > 0) throw new SharesReservedError(left);
  await deleteMarksOf(tx as unknown as Db, [gamePlayerId]);
  return deleted.length;
}

/**
 * Deletes every holding of the given players, reserved or not. Only for a
 * reset that deletes those players' orders in the same transaction — otherwise
 * it strands open sells with nothing behind them.
 */
export async function deleteHoldingsAlongWithOrders(tx: HoldingsTx, gamePlayerIds: readonly string[]): Promise<void> {
  if (gamePlayerIds.length === 0) return;
  await tx.delete(schema.portfolios).where(inArray(schema.portfolios.gamePlayerId, [...gamePlayerIds]));
  await deleteMarksOf(tx as unknown as Db, gamePlayerIds);
}

function removedColumns() {
  const { portfolios } = schema;
  return {
    id: portfolios.id,
    quantity: portfolios.quantity,
    avgCostBasis: portfolios.avgCostBasis,
    openedAt: portfolios.openedAt,
  };
}

/**
 * Where a position closes: when a removal leaves no shares owned, the holdings
 * row and its marks go together, in the removal's own transaction.
 */
async function closeIfEmpty(
  tx: HoldingsTx,
  position: PositionRef,
  row: { id: string; quantity: number; avgCostBasis: number; openedAt: string | null },
): Promise<RemovedShares> {
  const marksDb = tx as unknown as Db;
  let troughPnlPct: number | null;
  if (row.quantity === 0) {
    await tx.delete(schema.portfolios).where(eq(schema.portfolios.id, row.id));
    troughPnlPct = await onPositionClosed(marksDb, position.gamePlayerId, position.symbol);
  } else {
    const marks = await getMarks(marksDb, position.gamePlayerId, position.symbol);
    troughPnlPct = marks ? Number(marks.troughPnlPct) : null;
  }
  return {
    avgCostBasis: Number(row.avgCostBasis),
    openedAt: row.openedAt,
    remainingQuantity: row.quantity,
    troughPnlPct,
  };
}
