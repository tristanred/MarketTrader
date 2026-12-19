import { and, eq, gte, sql } from 'drizzle-orm';
import { schema } from '../db/index.js';

const { portfolios } = schema;

// NEGATIVE x3: this is the module that owns the table.
export async function removeAvailableShares(tx: any, position: { gamePlayerId: string; symbol: string }, quantity: number) {
  const [row] = await tx
    .update(portfolios)
    .set({ quantity: sql`${portfolios.quantity} - ${quantity}` })
    .where(and(eq(portfolios.gamePlayerId, position.gamePlayerId), gte(sql`${portfolios.quantity} - ${portfolios.reservedQuantity}`, quantity)))
    .returning({ id: portfolios.id, quantity: portfolios.quantity });
  if (row && row.quantity === 0) await tx.delete(schema.portfolios).where(eq(schema.portfolios.id, row.id));
  return row;
}

export async function openPosition(tx: any, position: { gamePlayerId: string; symbol: string }) {
  await tx.insert(portfolios).values({ ...position, quantity: 1, avgCostBasis: 1 });
}
