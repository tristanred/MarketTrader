import { eq } from 'drizzle-orm';
import { schema } from './index.js';

declare const db: any;
const { portfolios } = schema;

// NEGATIVE: the one-time conversion sets each holding to what the trade history says it is.
export async function backfillReservedQuantity(rebuilt: { quantity: number; reservedQuantity: number }) {
  await db.transaction(async (tx: any) => {
    await tx.update(portfolios).set({ quantity: rebuilt.quantity, reservedQuantity: rebuilt.reservedQuantity }).where(eq(portfolios.id, 'x'));
  });
}
