import { and, eq, gt } from 'drizzle-orm';
import type { TradeDirection } from '@markettrader/shared';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import { creditCash, debitCash } from './cash.js';
import {
  addShares,
  HoldingInvariantError,
  releaseShares,
  removeAvailableShares,
  removeReservedShares,
  reserveShares,
  type HoldingsTx,
  type RemovedShares,
} from './holdings.js';
import { orderIsOpen } from './open-order.js';

/**
 * A buy that should hold cash — not a bracket leg — has no `reservedCash` to
 * take or give back. Corrupt state, reported and never repaired, like
 * {@link HoldingInvariantError} for shares.
 */
export class CashHoldInvariantError extends Error {
  constructor(order: { symbol: string; gamePlayerId: string }, operation: 'take' | 'give back') {
    super(
      `a resting buy for ${order.symbol} of game player ${order.gamePlayerId} has no cash reservation to ${operation}`,
    );
    this.name = 'CashHoldInvariantError';
  }
}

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
async function isOrderOpen(tx: Db | HoldingsTx, tradeId: string): Promise<boolean> {
  const { trades } = schema;
  const [row] = await tx
    .select({ id: trades.id })
    .from(trades)
    .where(and(eq(trades.id, tradeId), orderIsOpen()))
    .limit(1);
  return row != null;
}

/*
 * What an open order holds — cash for a buy, shares for a sell — moves through
 * reserveForOrder, releaseOrderHold and settleFill, never through
 * `services/cash.ts` or `services/holdings.ts` directly; reverseFill undoes an
 * executed fill the same way. Each runs inside the caller's transaction and
 * reads what the order holds from its stored row, so a reservation, its refund
 * and its fill always move the same figure. Locks are taken in one order on
 * every path: the player's cash row, then the holding, then an existing
 * `trades` row — so releaseOrderHold and settleFill come before the guarded
 * flip of the order's status. reserveForOrder comes right after the insert of
 * a new order, whose row no other transaction can see until commit (ADR-021).
 */

/** An order just inserted, as `.returning()` gave it back, as far as its reservation is concerned. */
export interface NewOrderHold extends ReservationKeyed {
  gamePlayerId: string;
  symbol: string;
  direction: TradeDirection;
  quantity: number;
  /** Cash a reserving buy takes out of the balance, as stored (a string on Postgres, rounded to cents). */
  reservedCash: number | string | null;
}

/** Messages for a reservation the player cannot cover. */
export interface ReserveRefusalMessages {
  funds?: string;
  shares?: string;
}

/**
 * Sets aside what a new resting order needs: debits `reservedCash` for a buy,
 * reserves the shares of a sell. Takes nothing for a bracket take-profit or
 * stop-loss leg ({@link holdsOwnReservation}). Call it with the row the insert
 * returned, so the debit is the stored figure a cancel will refund.
 *
 * @throws {TradeError} `INSUFFICIENT_FUNDS` / `INSUFFICIENT_SHARES` when the player cannot cover it.
 * @throws {CashHoldInvariantError} for a buy inserted with no `reservedCash`.
 */
export async function reserveForOrder(
  tx: HoldingsTx,
  order: NewOrderHold,
  messages: ReserveRefusalMessages = {},
): Promise<void> {
  if (!holdsOwnReservation(order)) return;
  if (order.direction === 'buy') {
    if (order.reservedCash == null) throw new CashHoldInvariantError(order, 'take');
    await debitCash(tx, order.gamePlayerId, Number(order.reservedCash), messages.funds);
  } else {
    await reserveShares(tx, { gamePlayerId: order.gamePlayerId, symbol: order.symbol }, order.quantity, messages.shares);
  }
}

/** The columns of an open `trades` row that say what it holds. */
export interface OpenOrderHold extends ReservationKeyed {
  id: string;
  gamePlayerId: string;
  symbol: string;
  direction: string;
  quantity: number;
  reservedCash: number | string | null;
}

/**
 * Gives back what an open order holds, for a cancel or an expiry: refunds a
 * buy's `reservedCash`, releases a sell's reserved shares. Nothing for a
 * bracket leg. Call it before the guarded flip that closes the order.
 *
 * @throws the error `lostRace` builds when the shares are gone because the
 *   order stopped being open (a fill or cancel committed first).
 * @throws {HoldingInvariantError} when the order is still open and its holding
 *   does not reserve its shares: corrupt state, reported, never repaired.
 * @throws {CashHoldInvariantError} for a buy that records no `reservedCash`.
 */
export async function releaseOrderHold(tx: HoldingsTx, order: OpenOrderHold, lostRace: () => Error): Promise<void> {
  if (!holdsOwnReservation(order)) return;
  if (order.direction === 'buy') {
    // Every reserving buy is placed with its reservedCash, and only the fill
    // that closes it clears the column, so an open one without it is corrupt.
    if (order.reservedCash == null) throw new CashHoldInvariantError(order, 'give back');
    await creditCash(tx, order.gamePlayerId, Number(order.reservedCash));
    return;
  }
  try {
    await releaseShares(tx, { gamePlayerId: order.gamePlayerId, symbol: order.symbol }, order.quantity);
  } catch (err) {
    throw await classifyHoldingFailure(tx, err, order.id, lostRace);
  }
}

/** Cash an open order took out of the balance at placement; 0 for a sell, a bracket leg or no order. */
export function heldCash(order: OpenOrderHold | undefined): number {
  if (order == null || order.direction !== 'buy' || !holdsOwnReservation(order)) return 0;
  return Number(order.reservedCash ?? 0);
}

/** Whether an open order committed its shares at placement: a sell that {@link holdsOwnReservation}. */
export function holdsShares(order: OpenOrderHold | undefined): boolean {
  return order != null && order.direction === 'sell' && holdsOwnReservation(order);
}

/** One fill's movement of cash and shares. */
export interface FillMovement {
  gamePlayerId: string;
  symbol: string;
  direction: TradeDirection;
  quantity: number;
  price: number;
  /** ISO time the shares are bought at; opens the position when it is new. */
  executedAt: string;
  /** The resting order being filled; absent for an immediate market trade. */
  order?: OpenOrderHold | undefined;
}

/**
 * Moves a fill's cash and shares, consuming whatever the filled order held.
 * A buy pays `quantity × price`, less the cash its order reserved (a fill below
 * the reserved price refunds the difference), and adds the shares. A sell is
 * credited and removes the shares — from the reservation when its order holds
 * one, from what is available otherwise. Call it before the guarded statement
 * that flips the order to `executed` (or inserts the trade row).
 *
 * @returns what the sell removed (cost basis, open date, trough); null for a buy.
 * @throws {TradeError} `INSUFFICIENT_FUNDS` / `INSUFFICIENT_SHARES` when the player cannot cover it.
 * @throws the error `lostRace` builds, or {@link HoldingInvariantError}, as {@link releaseOrderHold}.
 */
export async function settleFill(
  tx: HoldingsTx,
  fill: FillMovement,
  lostRace: () => Error,
): Promise<RemovedShares | null> {
  const { gamePlayerId, quantity, price, order } = fill;
  const position = { gamePlayerId, symbol: fill.symbol };
  const cost = quantity * price;

  if (fill.direction === 'buy') {
    const reservedCash = heldCash(order);
    const fromBalance = cost - reservedCash;
    if (fromBalance >= 0) await debitCash(tx, gamePlayerId, fromBalance);
    else await creditCash(tx, gamePlayerId, -fromBalance);
    await addShares(tx, position, quantity, price, fill.executedAt);
    return null;
  }

  await creditCash(tx, gamePlayerId, cost);
  if (!holdsShares(order)) return removeAvailableShares(tx, position, quantity);
  try {
    return await removeReservedShares(tx, position, quantity);
  } catch (err) {
    throw await classifyHoldingFailure(tx, err, order!.id, lostRace);
  }
}

/** The fill of an executed trade, for an admin reversal: which way it went and at what price. */
export interface ExecutedFill {
  gamePlayerId: string;
  symbol: string;
  direction: TradeDirection;
  quantity: number;
  price: number;
}

/**
 * Undoes an executed trade's movement of cash and shares (admin reversal).
 * Undoing a buy refunds its cost and removes the shares; undoing a sell charges
 * the proceeds back and returns the shares — at the holding's own average cost
 * when it still exists, at the sale price when the sale had closed it (the
 * trade row does not record what the sold shares cost).
 *
 * @throws {TradeError} `INSUFFICIENT_FUNDS` / `INSUFFICIENT_SHARES` when the
 *   player no longer has the cash, or the shares free of open sell orders.
 */
export async function reverseFill(tx: HoldingsTx, fill: ExecutedFill, now: string): Promise<void> {
  const position = { gamePlayerId: fill.gamePlayerId, symbol: fill.symbol };
  const amount = fill.quantity * fill.price;
  if (fill.direction === 'buy') {
    await creditCash(tx, fill.gamePlayerId, amount);
    await removeAvailableShares(tx, position, fill.quantity);
  } else {
    await debitCash(tx, fill.gamePlayerId, amount);
    await addShares(tx, position, fill.quantity, fill.price, now, { keepAverage: true });
  }
}

/**
 * A reservation guard that fails re-reads the order: no longer open means an
 * ordinary lost race and becomes `lostRace()`; still open means the holding is
 * wrong, and the original error stands.
 */
async function classifyHoldingFailure(
  tx: HoldingsTx,
  err: unknown,
  orderId: string,
  lostRace: () => Error,
): Promise<unknown> {
  if (err instanceof HoldingInvariantError && !(await isOrderOpen(tx, orderId))) return lostRace();
  return err;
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
    .where(and(orderIsOpen(), eq(trades.direction, 'sell')));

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
