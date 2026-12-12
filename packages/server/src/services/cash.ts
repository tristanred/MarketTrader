import { and, eq, gte, sql } from 'drizzle-orm';
import { schema } from '../db/index.js';
import { TradeError } from '../providers/index.js';
import type { HoldingsTx } from './holdings.js';

/**
 * The one writer of `game_players.cash_balance`. Like `services/holdings.ts`,
 * every write is a single statement inside the caller's transaction, so it
 * commits or rolls back with the order, trade or audit row that explains it.
 *
 * `cashBalance` is the cash a player can spend now: open buy orders have
 * already taken theirs out (it is on their `trades.reserved_cash`).
 */
export type CashTx = HoldingsTx;

const DEFAULT_INSUFFICIENT_FUNDS = 'Insufficient cash balance for this purchase';

function assertAmount(amount: number): void {
  // A negative debit is a credit that skips the affordability guard; a NaN
  // writes NULL into a NOT NULL column on SQLite. Both are caller bugs.
  if (!Number.isFinite(amount) || amount < 0) {
    throw new RangeError(`cash amount must be a finite, non-negative number; got ${amount}`);
  }
}

/**
 * Takes `amount` out of the player's balance, relative to the stored value and
 * guarded on the row still covering it, so two concurrent debits can never both
 * pass against one balance (Postgres READ COMMITTED re-checks the guard against
 * the row a blocked UPDATE resumes on).
 *
 * @throws {TradeError} `INSUFFICIENT_FUNDS` (with `message`) when the balance does not cover it.
 * @throws {Error} when the game player does not exist.
 */
export async function debitCash(
  tx: CashTx,
  gamePlayerId: string,
  amount: number,
  message = DEFAULT_INSUFFICIENT_FUNDS,
): Promise<void> {
  assertAmount(amount);
  const { gamePlayers } = schema;
  const debited = await tx
    .update(gamePlayers)
    .set({ cashBalance: sql`${gamePlayers.cashBalance} - ${amount}` })
    .where(and(eq(gamePlayers.id, gamePlayerId), gte(gamePlayers.cashBalance, amount)))
    .returning({ id: gamePlayers.id });
  if (debited.length > 0) return;
  // The guard cannot tell a short balance from a missing row; only the failure
  // path pays for the read that does.
  const [exists] = await tx
    .select({ id: gamePlayers.id })
    .from(gamePlayers)
    .where(eq(gamePlayers.id, gamePlayerId))
    .limit(1);
  if (!exists) throw new Error(`GamePlayer not found: ${gamePlayerId}`);
  throw new TradeError('INSUFFICIENT_FUNDS', message);
}

/**
 * Adds `amount` to the player's balance, relative to the stored value.
 *
 * @throws {Error} when the game player does not exist.
 */
export async function creditCash(tx: CashTx, gamePlayerId: string, amount: number): Promise<void> {
  assertAmount(amount);
  const { gamePlayers } = schema;
  const credited = await tx
    .update(gamePlayers)
    .set({ cashBalance: sql`${gamePlayers.cashBalance} + ${amount}` })
    .where(eq(gamePlayers.id, gamePlayerId))
    .returning({ id: gamePlayers.id });
  if (credited.length === 0) throw new Error(`GamePlayer not found: ${gamePlayerId}`);
}

/**
 * Sets the balance to an operator-chosen value (admin cash edit). Absolute on
 * purpose: the new value comes from the operator, not from an earlier read.
 * Open buy orders keep the cash they reserved on top of it.
 *
 * @returns the balance before the write, read in the same transaction; null when
 *   the game player does not exist, or is deleted before the write lands (nothing is written).
 */
export async function setCashBalance(tx: CashTx, gamePlayerId: string, value: number): Promise<number | null> {
  assertAmount(value);
  const { gamePlayers } = schema;
  const [before] = await tx
    .select({ cashBalance: gamePlayers.cashBalance })
    .from(gamePlayers)
    .where(eq(gamePlayers.id, gamePlayerId))
    .limit(1);
  if (!before) return null;
  const written = await tx
    .update(gamePlayers)
    .set({ cashBalance: value })
    .where(eq(gamePlayers.id, gamePlayerId))
    .returning({ id: gamePlayers.id });
  if (written.length === 0) return null;
  return Number(before.cashBalance);
}

/**
 * Restores every player of a game to `startingBalance`. Only for a reset that
 * deletes those players' trades and holdings in the same transaction —
 * otherwise an open buy's reservation would be refunded twice.
 */
export async function resetGameCash(tx: CashTx, gameId: string, startingBalance: number): Promise<void> {
  assertAmount(startingBalance);
  const { gamePlayers } = schema;
  await tx.update(gamePlayers).set({ cashBalance: startingBalance }).where(eq(gamePlayers.gameId, gameId));
}
