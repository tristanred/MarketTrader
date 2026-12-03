import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from './index.js';
import { schema } from './index.js';
import { findReservationDrift, holdsOwnReservation } from '../services/order-reservation.js';
import { onPositionOpened } from '../services/position-high-water.js';

/** `system_settings` key whose presence means the conversion has already run on this database. */
export const RESERVED_QUANTITY_MARKER_KEY = 'data_migration.reserved_quantity';

/** One position the conversion rebuilt, as it now stands in `portfolios`. */
export interface ConvertedPosition {
  gamePlayerId: string;
  symbol: string;
  /** Shares owned, including those committed to open sells. */
  quantity: number;
  reservedQuantity: number;
  avgCostBasis: number;
  openedAt: string;
  /** False when the holdings row had been deleted by the order and was re-created. */
  rowExisted: boolean;
}

/** What {@link backfillReservedQuantity} did. */
export interface ReservedQuantityBackfillReport {
  /** True when an earlier run had already converted this database; nothing was written. */
  alreadyApplied: boolean;
  positions: ConvertedPosition[];
  /** `position_high_water` rows deleted because their position is closed. */
  staleMarksRemoved: number;
}

/**
 * A position's executed trades do not add up to the shares its holdings row and
 * open sell orders account for, so its cost basis cannot be rebuilt. Aborts the
 * whole conversion: nothing is written.
 */
export class BackfillReconciliationError extends Error {
  constructor(
    readonly gamePlayerId: string,
    readonly symbol: string,
    detail: string,
  ) {
    super(`reserved-quantity conversion: ${symbol} of game player ${gamePlayerId} does not reconcile: ${detail}`);
    this.name = 'BackfillReconciliationError';
  }
}

interface ReplayedPosition {
  quantity: number;
  avgCostBasis: number;
  openedAt: string | null;
}

async function replayExecutedTrades(db: Db, gamePlayerId: string, symbol: string): Promise<ReplayedPosition> {
  const { trades } = schema;
  const executed = await db
    .select({
      id: trades.id,
      direction: trades.direction,
      quantity: trades.quantity,
      price: trades.price,
      executedAt: trades.executedAt,
      placedAt: trades.placedAt,
    })
    .from(trades)
    .where(
      and(eq(trades.gamePlayerId, gamePlayerId), eq(trades.symbol, symbol), eq(trades.status, 'executed')),
    );

  const ordered = executed
    .map((t) => {
      if (t.executedAt == null || t.price == null) {
        throw new BackfillReconciliationError(gamePlayerId, symbol, `executed trade ${t.id} has no price or fill time`);
      }
      // Field by field, not `{ ...t }`: a spread row still reads as one whose
      // `price` is the raw decimal column (a string on Postgres).
      return {
        id: t.id,
        direction: t.direction,
        quantity: t.quantity,
        placedAt: t.placedAt,
        executedAt: t.executedAt,
        price: Number(t.price),
      };
    })
    .sort(
      (a, b) =>
        a.executedAt.localeCompare(b.executedAt) || a.placedAt.localeCompare(b.placedAt) || a.id.localeCompare(b.id),
    );

  let quantity = 0;
  let avgCostBasis = 0;
  let openedAt: string | null = null;
  for (const t of ordered) {
    if (t.direction === 'buy') {
      // Same weighted average the fill path writes for an add-on buy.
      avgCostBasis = quantity === 0 ? t.price : (quantity * avgCostBasis + t.quantity * t.price) / (quantity + t.quantity);
      if (quantity === 0) openedAt = t.executedAt;
      quantity += t.quantity;
    } else {
      if (t.quantity > quantity) {
        throw new BackfillReconciliationError(
          gamePlayerId,
          symbol,
          `trade ${t.id} sold ${t.quantity} when the executed trades before it leave ${quantity}`,
        );
      }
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
 * One-time conversion to the owned-shares model. Before it, an open sell order
 * had taken its shares out of `portfolios` (deleting the row at zero); after it
 * they are back in the holding and counted in `reserved_quantity`. Cost basis
 * and open date are rebuilt by replaying the position's executed trades.
 *
 * Runs in one transaction and records {@link RESERVED_QUANTITY_MARKER_KEY}, so
 * a second call is a no-op. Also deletes `position_high_water` rows whose
 * position is closed, which the old model left behind.
 *
 * @throws {BackfillReconciliationError} when a position's history does not add
 *   up, or the reservation invariant does not hold afterwards. Nothing is written.
 */
export async function backfillReservedQuantity(db: Db): Promise<ReservedQuantityBackfillReport> {
  const { portfolios, positionHighWater, systemSettings, trades } = schema;

  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;

    const [marker] = await tx
      .select({ key: systemSettings.key })
      .from(systemSettings)
      .where(eq(systemSettings.key, RESERVED_QUANTITY_MARKER_KEY))
      .limit(1);
    if (marker) return { alreadyApplied: true, positions: [], staleMarksRemoved: 0 };

    const openSells = await tx
      .select({
        gamePlayerId: trades.gamePlayerId,
        symbol: trades.symbol,
        quantity: trades.quantity,
        parentTradeId: trades.parentTradeId,
        bracketRole: trades.bracketRole,
      })
      .from(trades)
      .where(and(inArray(trades.status, ['pending', 'working']), eq(trades.direction, 'sell')));

    const heldByOrders = new Map<string, { gamePlayerId: string; symbol: string; quantity: number }>();
    for (const order of openSells) {
      if (!holdsOwnReservation(order)) continue;
      const key = `${order.gamePlayerId}\u0000${order.symbol}`;
      const entry = heldByOrders.get(key) ?? { gamePlayerId: order.gamePlayerId, symbol: order.symbol, quantity: 0 };
      entry.quantity += order.quantity;
      heldByOrders.set(key, entry);
    }

    const positions: ConvertedPosition[] = [];
    for (const held of heldByOrders.values()) {
      const { gamePlayerId, symbol } = held;
      const position = and(eq(portfolios.gamePlayerId, gamePlayerId), eq(portfolios.symbol, symbol));
      const [row] = await tx
        .select({ id: portfolios.id, quantity: portfolios.quantity })
        .from(portfolios)
        .where(position)
        .limit(1);

      const replayed = await replayExecutedTrades(tx, gamePlayerId, symbol);
      const accountedFor = (row?.quantity ?? 0) + held.quantity;
      if (replayed.quantity !== accountedFor || replayed.openedAt == null) {
        throw new BackfillReconciliationError(
          gamePlayerId,
          symbol,
          `executed trades leave ${replayed.quantity} shares, but the holdings row has ${row?.quantity ?? 0} and open sell orders hold ${held.quantity}`,
        );
      }

      const rebuilt = {
        quantity: replayed.quantity,
        reservedQuantity: held.quantity,
        avgCostBasis: replayed.avgCostBasis,
        openedAt: replayed.openedAt,
      };
      if (row) {
        await tx.update(portfolios).set(rebuilt).where(eq(portfolios.id, row.id));
      } else {
        await tx.insert(portfolios).values({ gamePlayerId, symbol, ...rebuilt });
      }

      // The marks row must describe this position. One left by a re-buy made
      // while the order held the shares, or none at all, is replaced by the
      // state at open: no gain, no loss, valued at cost.
      const [marks] = await tx
        .select({ openedAt: positionHighWater.openedAt })
        .from(positionHighWater)
        .where(and(eq(positionHighWater.gamePlayerId, gamePlayerId), eq(positionHighWater.symbol, symbol)))
        .limit(1);
      if (marks?.openedAt !== rebuilt.openedAt) {
        await onPositionOpened(tx, {
          gamePlayerId,
          symbol,
          openedAt: rebuilt.openedAt,
          currentPrice: rebuilt.avgCostBasis,
          quantity: rebuilt.quantity,
          avgCostBasis: rebuilt.avgCostBasis,
        });
      }

      positions.push({ gamePlayerId, symbol, ...rebuilt, rowExisted: row != null });
    }

    const held = new Set(
      (await tx.select({ gamePlayerId: portfolios.gamePlayerId, symbol: portfolios.symbol }).from(portfolios)).map(
        (p) => `${p.gamePlayerId}\u0000${p.symbol}`,
      ),
    );
    const allMarks = await tx
      .select({ gamePlayerId: positionHighWater.gamePlayerId, symbol: positionHighWater.symbol })
      .from(positionHighWater);
    let staleMarksRemoved = 0;
    for (const m of allMarks) {
      if (held.has(`${m.gamePlayerId}\u0000${m.symbol}`)) continue;
      await tx
        .delete(positionHighWater)
        .where(and(eq(positionHighWater.gamePlayerId, m.gamePlayerId), eq(positionHighWater.symbol, m.symbol)));
      staleMarksRemoved++;
    }

    const [drift] = await findReservationDrift(tx);
    if (drift) {
      throw new BackfillReconciliationError(
        drift.gamePlayerId,
        drift.symbol,
        `after conversion the holding reserves ${drift.reservedQuantity} shares but open sell orders hold ${drift.openSellQuantity}`,
      );
    }

    await tx.insert(systemSettings).values({
      key: RESERVED_QUANTITY_MARKER_KEY,
      value: JSON.stringify({ appliedAt: new Date().toISOString(), positions: positions.length, staleMarksRemoved }),
      updatedBy: null,
    });

    return { alreadyApplied: false, positions, staleMarksRemoved };
  });
}

/** Renders a conversion report as the lines printed at boot and by `--migrate-only`. */
export function describeBackfillReport(report: ReservedQuantityBackfillReport): string[] {
  if (report.alreadyApplied) return ['reserved-quantity conversion: already applied, nothing to do'];
  return [
    `reserved-quantity conversion: rebuilt ${report.positions.length} position(s), removed ${report.staleMarksRemoved} stale marks row(s)`,
    ...report.positions.map(
      (p) =>
        `  ${p.symbol} (game player ${p.gamePlayerId}): ${p.quantity} owned, ${p.reservedQuantity} in open sell orders, avg cost ${p.avgCostBasis}, opened ${p.openedAt}${p.rowExisted ? '' : ', holdings row re-created'}`,
    ),
  ];
}
