import { and, eq, sql } from 'drizzle-orm';
import { schema } from '../db/index.js';

// POSITIVE: the old placement path — a service taking shares out of the holding itself.
export async function decrementHolding(tx: any, gamePlayerId: string, symbol: string, quantity: number) {
  await tx
    .update(schema.portfolios)
    .set({ quantity: sql`${schema.portfolios.quantity} - ${quantity}` })
    .where(and(eq(schema.portfolios.gamePlayerId, gamePlayerId), eq(schema.portfolios.symbol, symbol)));
}
