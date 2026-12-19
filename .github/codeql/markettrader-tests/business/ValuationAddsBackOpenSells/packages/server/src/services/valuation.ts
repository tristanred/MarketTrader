import { and, eq, inArray, or } from 'drizzle-orm';
import { schema } from '../db/index.js';
import { holdsOwnReservation } from './order-reservation.js';

const { portfolios, trades } = schema;

// POSITIVE (one result, at the open-order +=; the holdings += is not tied to an open-order query).
export async function valueOf(db: any, id: string, price: number) {
  let total = 0;
  const holdings = await db.select().from(portfolios).where(eq(portfolios.gamePlayerId, id));
  for (const h of holdings) {
    total += h.quantity * price;
  }
  const open = await db
    .select()
    .from(trades)
    .where(and(eq(trades.gamePlayerId, id), inArray(trades.status, ['pending', 'working'])));
  for (const row of open) {
    if (row.direction === 'buy') total += Number(row.reservedCash ?? 0);
    else total += row.quantity * price;
  }
  return total;
}

// POSITIVE: or(eq(...)) spelling of the open-status filter, schema.trades spelling.
export async function valueOf2(db: any, price: number) {
  let total = 0;
  const rows = await db.select().from(schema.trades).where(or(eq(schema.trades.status, 'working'), eq(schema.trades.status, 'pending')));
  for (const r of rows) {
    if (r.direction === 'sell') total += r.quantity * price;
  }
  return total;
}

// POSITIVE: skipping bracket children was the old rule. The remaining sells'
// shares are in portfolios too, so adding them is still a double count.
export async function valueOfSkippingChildren(db: any, id: string, price: number) {
  let total = 0;
  const open = await db.select().from(trades).where(and(eq(trades.gamePlayerId, id), inArray(trades.status, ['pending', 'working'])));
  for (const row of open) {
    if (row.parentTradeId != null && row.bracketRole !== 'entry') continue;
    if (row.direction === 'sell') total += row.quantity * price;
  }
  return total;
}

// POSITIVE: destructured loop variable.
export async function valueOfDestructured(db: any, price: number) {
  let total = 0;
  const rows = await db
    .select({ quantity: trades.quantity, direction: trades.direction })
    .from(trades)
    .where(inArray(trades.status, ['pending', 'working']));
  for (const { quantity, direction } of rows) {
    if (direction === 'sell') total += quantity * price;
  }
  return total;
}

// POSITIVE: the shared predicate as a row test does not make the add-back right.
export async function valueOfRowTested(db: any, price: number) {
  let total = 0;
  const open = await db.select().from(trades).where(inArray(trades.status, ['pending', 'working']));
  for (const row of open) {
    if (!holdsOwnReservation(row)) continue;
    if (row.direction === 'sell') total += row.quantity * price;
  }
  return total;
}

// POSITIVE: reduce spelling.
export async function valueOfReduced(db: any, id: string, price: number) {
  const openSells = await db
    .select({ quantity: trades.quantity })
    .from(trades)
    .where(and(eq(trades.gamePlayerId, id), inArray(trades.status, ['pending', 'working']), eq(trades.direction, 'sell')));
  return openSells.reduce((sum: number, o: { quantity: number }) => sum + o.quantity * price, 0);
}

// NEGATIVE: the correct shape. Holdings are valued once; open orders add only the cash buys hold.
export async function valueOfCorrect(db: any, id: string, price: number) {
  let total = 0;
  const holdings = await db.select().from(portfolios).where(eq(portfolios.gamePlayerId, id));
  for (const h of holdings) {
    total += h.quantity * price;
  }
  const openBuys = await db
    .select({ reservedCash: trades.reservedCash })
    .from(trades)
    .where(and(eq(trades.gamePlayerId, id), inArray(trades.status, ['pending', 'working']), eq(trades.direction, 'buy')));
  for (const o of openBuys) {
    total += Number(o.reservedCash ?? 0);
  }
  return total + openBuys.reduce((sum: number, o: { reservedCash: number | null }) => sum + Number(o.reservedCash ?? 0), 0);
}

// NEGATIVE: executed history, not open orders.
export async function realized(db: any, price: number) {
  let total = 0;
  const done = await db.select().from(trades).where(eq(trades.status, 'executed'));
  for (const row of done) total += row.quantity * price;
  return total;
}

// NEGATIVE: counting the shares open sells hold (no price, no value) is how the reservation check works.
export async function reservedShares(db: any, id: string) {
  let shares = 0;
  const open = await db.select().from(trades).where(and(eq(trades.gamePlayerId, id), inArray(trades.status, ['pending', 'working'])));
  for (const row of open) {
    if (holdsOwnReservation(row) && row.direction === 'sell') shares += row.quantity;
  }
  return shares;
}
