import { eq } from 'drizzle-orm';
import { schema } from './index.js';

const { portfolios } = schema;

// NEGATIVE x2: the one-time conversion rebuilds rows the old model deleted.
export async function backfillReservedQuantity(db: any) {
  await db.transaction(async (tx: any) => {
    await tx.update(portfolios).set({ quantity: 150, reservedQuantity: 150 }).where(eq(portfolios.id, 'x'));
    await tx.insert(portfolios).values({ gamePlayerId: 'p', symbol: 'SNDK', quantity: 150, reservedQuantity: 150, avgCostBasis: 1 });
  });
}
