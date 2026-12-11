import { and, eq, gte, sql } from 'drizzle-orm';
import { schema } from '../db/index.js';

const { gamePlayers } = schema;

// NEGATIVE x2: this is the module that owns the column.
export async function debitCash(tx: any, gamePlayerId: string, amount: number) {
  await tx
    .update(gamePlayers)
    .set({ cashBalance: sql`${gamePlayers.cashBalance} - ${amount}` })
    .where(and(eq(gamePlayers.id, gamePlayerId), gte(gamePlayers.cashBalance, amount)));
}

export async function resetGameCash(tx: any, gameId: string, startingBalance: number) {
  await tx.update(schema.gamePlayers).set({ cashBalance: startingBalance }).where(eq(gamePlayers.gameId, gameId));
}
