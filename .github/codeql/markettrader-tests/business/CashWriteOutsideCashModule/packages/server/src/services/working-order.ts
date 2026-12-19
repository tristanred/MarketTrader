import { eq, sql } from 'drizzle-orm';
import { schema } from '../db/index.js';

// POSITIVE: the old refund — a service moving cash itself.
export async function refund(tx: any, gamePlayerId: string, amount: number) {
  await tx
    .update(schema.gamePlayers)
    .set({ cashBalance: sql`${schema.gamePlayers.cashBalance} + ${amount}` })
    .where(eq(schema.gamePlayers.id, gamePlayerId));
}

// NEGATIVE: another column of the same table.
export async function touch(tx: any, gamePlayerId: string) {
  await tx.update(schema.gamePlayers).set({ lastSeenUnlockAt: 'now' }).where(eq(schema.gamePlayers.id, gamePlayerId));
}
