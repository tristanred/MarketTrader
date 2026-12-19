import { expect } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import type { Db } from '../../src/db/index.js';
import { schema } from '../../src/db/index.js';
import { findReservationDrift, holdsOwnReservation } from '../../src/services/order-reservation.js';

/**
 * Asserts that every holding's `reservedQuantity` equals the shares its open
 * reserving sell orders ask for. Run it after each test of a suite that places,
 * cancels or fills orders.
 *
 * Pass the test's own game players: `createTestDb()` shares one database per
 * test file, so rows that another test left behind on purpose (a deliberately
 * corrupted holding, say) must not fail this one.
 */
export async function expectReservationInvariant(db: Db, gamePlayerIds?: readonly string[]): Promise<void> {
  const drift = await findReservationDrift(db);
  const mine = gamePlayerIds ? drift.filter((d) => gamePlayerIds.includes(d.gamePlayerId)) : drift;
  expect(mine, 'holdings whose reserved quantity disagrees with their open sell orders').toEqual([]);
}

/** One game player whose cash does not reconcile; see {@link expectCashInvariant}. */
interface CashDrift {
  gamePlayerId: string;
  problem: string;
}

/**
 * Asserts the cash side of the reservation model for the given game players:
 * - the balance is never negative;
 * - every open order that {@link holdsOwnReservation} as a buy carries a positive
 *   `reservedCash`, and no other open order carries any;
 * - the balance replays from the game's `startingBalance`: minus every executed
 *   buy's `quantity × price`, plus every executed sell's, minus the cash open
 *   buys hold.
 *
 * The replay only holds for players no admin has set the cash of
 * (`PATCH /admin/players/:id/cash` writes a balance no trade explains), so it is
 * a test invariant, not a production check. List players whose balance a test
 * wrote by hand in `balanceSetByHand`: they get every check but the replay.
 */
export async function expectCashInvariant(
  db: Db,
  gamePlayerIds: readonly string[],
  options: { balanceSetByHand?: readonly string[] } = {},
): Promise<void> {
  if (gamePlayerIds.length === 0) return;
  const { gamePlayers, games, trades } = schema;
  const players = await db
    .select({ id: gamePlayers.id, cashBalance: gamePlayers.cashBalance, startingBalance: games.startingBalance })
    .from(gamePlayers)
    .innerJoin(games, eq(gamePlayers.gameId, games.id))
    .where(inArray(gamePlayers.id, [...gamePlayerIds]));
  const rows = await db.select().from(trades).where(inArray(trades.gamePlayerId, [...gamePlayerIds]));

  const drift: CashDrift[] = [];
  for (const player of players) {
    const cash = Number(player.cashBalance);
    if (cash < 0) drift.push({ gamePlayerId: player.id, problem: `negative balance ${cash}` });

    let expected = Number(player.startingBalance);
    for (const t of rows.filter((r) => r.gamePlayerId === player.id)) {
      const reserved = t.reservedCash == null ? null : Number(t.reservedCash);
      if (t.status === 'executed') {
        const amount = t.quantity * Number(t.price);
        expected += t.direction === 'buy' ? -amount : amount;
      } else if (t.status === 'working' || t.status === 'pending') {
        const shouldHoldCash = t.direction === 'buy' && holdsOwnReservation(t);
        if (shouldHoldCash && !(reserved != null && reserved > 0)) {
          drift.push({ gamePlayerId: player.id, problem: `open buy ${t.id} holds no cash` });
        }
        if (!shouldHoldCash && reserved != null) {
          drift.push({ gamePlayerId: player.id, problem: `open order ${t.id} carries cash it never took` });
        }
        if (shouldHoldCash && reserved != null) expected -= reserved;
      }
    }
    const replays = !options.balanceSetByHand?.includes(player.id);
    if (replays && Math.abs(expected - cash) > 1e-6 * Math.max(1, Math.abs(expected))) {
      drift.push({ gamePlayerId: player.id, problem: `balance ${cash}, trades replay to ${expected}` });
    }
  }
  expect(drift, 'game players whose cash does not reconcile with their trades and open orders').toEqual([]);
}
