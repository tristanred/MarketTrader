import { eq, sql } from 'drizzle-orm';
import { schema } from '../db/index.js';

const { gamePlayers } = schema;

// NEGATIVE (allowlisted): the operator's value, written as passed.
export async function setCashBalance(tx: any, gamePlayerId: string, value: number) {
  const [before] = await tx.select().from(gamePlayers).where(eq(gamePlayers.id, gamePlayerId));
  await tx.update(gamePlayers).set({ cashBalance: value }).where(eq(gamePlayers.id, gamePlayerId));
  return before;
}

// NEGATIVE (allowlisted): the reset restores the starting balance, as passed.
export async function resetGameCash(tx: any, gameId: string, startingBalance: number) {
  await tx.update(gamePlayers).set({ cashBalance: startingBalance }).where(eq(gamePlayers.gameId, gameId));
}

// NEGATIVE: relative writes are what the rest of the module makes.
export async function creditCash(tx: any, gamePlayerId: string, amount: number) {
  await tx.update(gamePlayers).set({ cashBalance: sql`${gamePlayers.cashBalance} + ${amount}` }).where(eq(gamePlayers.id, gamePlayerId));
}

// POSITIVE: an allowlisted name does not cover a value derived from an earlier read.
export async function setCashBalanceFromRead(tx: any, gamePlayerId: string, value: number) {
  const [before] = await tx.select().from(gamePlayers).where(eq(gamePlayers.id, gamePlayerId));
  await tx.update(gamePlayers).set({ cashBalance: Number(before.cashBalance) + value }).where(eq(gamePlayers.id, gamePlayerId));
}

// POSITIVE: an absolute write in the module, outside the two allowlisted functions.
export async function debitAbsolute(tx: any, gamePlayerId: string, cash: number, amount: number) {
  await tx.update(gamePlayers).set({ cashBalance: cash - amount }).where(eq(gamePlayers.id, gamePlayerId));
}
