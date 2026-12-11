import { eq, sql } from 'drizzle-orm';
import { schema } from '../../db/index.js';

declare const db: any;
declare const app: any;
const { gamePlayers, portfolios, users } = schema;

// POSITIVE: an absolute balance computed from a stale read, shorthand payload.
app.patch('/admin/players/:playerId/bonus', {}, async (request: any) => {
  const [pl] = await db.select().from(gamePlayers).where(eq(gamePlayers.id, request.params.playerId));
  const cashBalance = Number(pl.cashBalance) + request.body.bonus;
  await db.transaction(async (tx: any) => {
    await tx.update(gamePlayers).set({ cashBalance }).where(eq(gamePlayers.id, request.params.playerId));
  });
});

// POSITIVE: absolute quantity computed from a stale read; schema.portfolios spelling.
app.post('/admin/players/:playerId/holdings', {}, async (request: any) => {
  const [h] = await db.select().from(portfolios).where(eq(portfolios.gamePlayerId, request.params.playerId));
  const newQty = h.quantity + request.body.quantityDelta;
  await db.transaction(async (tx: any) => {
    await tx.update(schema.portfolios).set({ quantity: newQty, avgCostBasis: 1 }).where(eq(portfolios.id, h.id));
  });
});

// NEGATIVE: relative writes.
app.post('/admin/players/:playerId/refund', {}, async (request: any) => {
  await db.transaction(async (tx: any) => {
    await tx.update(gamePlayers).set({ cashBalance: sql`${gamePlayers.cashBalance} + ${request.body.amount}` }).where(eq(gamePlayers.id, request.params.playerId));
    await tx.update(portfolios).set({ quantity: sql`${portfolios.quantity} - ${1}` }).where(eq(portfolios.id, 'x'));
  });
});

// NEGATIVE: other columns / tables / non-Drizzle `.set`.
export async function unrelated(m: Map<string, unknown>) {
  await db.update(gamePlayers).set({ lastSeenUnlockAt: 'now' }).where(eq(gamePlayers.id, 'x'));
  await db.update(users).set({ quantity: 3 }).where(eq(users.id, 'x'));
  m.set('k', { cashBalance: 5 });
}

// POSITIVE: a reset written in a route is not allowlisted; only resetGameCash in services/cash.ts is.
app.post('/admin/games/:id/reset', {}, async (request: any) => {
  const [game] = await db.select().from(schema.games).where(eq(schema.games.id, request.params.id));
  await db.transaction(async (tx: any) => {
    await tx.update(gamePlayers).set({ cashBalance: Number(game.startingBalance) }).where(eq(gamePlayers.gameId, request.params.id));
  });
});

// POSITIVE: the admin cash route no longer has an allowlist of its own; a write
// derived from an earlier read is flagged there like anywhere else.
app.patch('/admin/players/:playerId/cash', {}, async (request: any) => {
  const [existing] = await db.select().from(gamePlayers).where(eq(gamePlayers.id, request.params.playerId));
  await db.transaction(async (tx: any) => {
    await tx.update(gamePlayers).set({ cashBalance: Number(existing.cashBalance) + 1 }).where(eq(gamePlayers.id, request.params.playerId));
  });
});

// POSITIVE: payload built in a variable, write nested in an if.
export async function viaPatchObject(id: string, newCash: number, flag: boolean) {
  const patch = { cashBalance: newCash };
  await db.transaction(async (tx: any) => {
    if (flag) {
      await tx.update(gamePlayers).set(patch).where(eq(gamePlayers.id, id));
    }
  });
}

// POSITIVE: absolute write in a service function (no route at all).
export async function serviceAbsolute(id: string, cash: number) {
  await db.transaction(async (tx: any) => {
    await tx.update(gamePlayers).set({ cashBalance: cash - 1 }).where(eq(gamePlayers.id, id));
  });
}

// POSITIVE: an absolute reserved count computed from an earlier read loses a concurrent order.
export async function reserveAbsolute(id: string, n: number) {
  const [h] = await db.select().from(portfolios).where(eq(portfolios.id, id));
  await db.transaction(async (tx: any) => {
    await tx.update(portfolios).set({ reservedQuantity: h.reservedQuantity + n }).where(eq(portfolios.id, id));
  });
}

// NEGATIVE: relative reserved-count writes, as the holdings module makes them.
export async function reserveRelative(id: string, n: number) {
  await db.transaction(async (tx: any) => {
    await tx.update(portfolios).set({ reservedQuantity: sql`${portfolios.reservedQuantity} + ${n}` }).where(eq(portfolios.id, id));
    await tx
      .update(portfolios)
      .set({ quantity: sql`${portfolios.quantity} - ${n}`, reservedQuantity: sql`${portfolios.reservedQuantity} - ${n}` })
      .where(eq(portfolios.id, id));
  });
}
