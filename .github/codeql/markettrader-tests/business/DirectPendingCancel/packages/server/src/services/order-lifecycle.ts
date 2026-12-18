import { and, eq } from 'drizzle-orm';
import { schema } from '../db/index.js';
import { orderIsOpen } from './open-order.js';

const { trades } = schema;

// NEGATIVE: the lifecycle module owns the reservation release.
export async function cancelOpenOrder(db: any, input: { gamePlayerId: string; tradeId: string; reason: string }) {
  await db.transaction(async (tx: any) => {
    await tx
      .update(trades)
      .set({ status: 'cancelled', cancelReason: input.reason })
      .where(and(eq(trades.id, input.tradeId), eq(trades.gamePlayerId, input.gamePlayerId), orderIsOpen()));
  });
}
