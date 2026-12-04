import { expect } from 'vitest';
import type { Db } from '../../src/db/index.js';
import { findReservationDrift } from '../../src/services/order-reservation.js';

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
