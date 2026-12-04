import { eq, or } from 'drizzle-orm';
import { schema } from '../db/index.js';
import { assertOpenOrderCapacity } from '../limits/quota-counts.js';

declare const db: any;
const { trades } = schema;

type Limit = { max: number | null } | undefined;

// POSITIVE: queues a pending row with no cap.
export async function reserveUncapped(gamePlayerId: string) {
  return db.transaction(async (tx: any) => {
    await tx.insert(trades).values({ gamePlayerId, status: 'pending' });
  });
}

// POSITIVE: schema.trades spelling, working row.
export async function placeUncapped(gamePlayerId: string) {
  await db.insert(schema.trades).values({ gamePlayerId, status: 'working' });
}

// NEGATIVE: the capacity check runs in the same function (the real placeWorkingOrder shape).
export async function placeCapped(gamePlayerId: string, openOrderLimit: Limit) {
  return db.transaction(async (tx: any) => {
    await assertOpenOrderCapacity(tx, gamePlayerId, 1, openOrderLimit);
    await tx.insert(trades).values({ gamePlayerId, status: 'working' });
  });
}

async function assertUnderCap(tx: any, gamePlayerId: string, openOrderLimit: Limit) {
  await assertOpenOrderCapacity(tx, gamePlayerId, 1, openOrderLimit);
}

// NEGATIVE: cap enforced through a helper.
export async function placeViaHelper(gamePlayerId: string, openOrderLimit: Limit) {
  return db.transaction(async (tx: any) => {
    await assertUnderCap(tx, gamePlayerId, openOrderLimit);
    await tx.insert(trades).values({ gamePlayerId, status: 'pending' });
  });
}

async function insertRow(tx: any, gamePlayerId: string) {
  await tx.insert(trades).values({ gamePlayerId, status: 'working' });
}

// NEGATIVE: the inserting helper's same-file caller enforces the cap (the bracket-children shape).
export async function placeThroughInsertHelper(gamePlayerId: string, openOrderLimit: Limit) {
  return db.transaction(async (tx: any) => {
    await assertOpenOrderCapacity(tx, gamePlayerId, 3, openOrderLimit);
    await insertRow(tx, gamePlayerId);
  });
}

// NEGATIVE: executed rows are not open orders.
export async function recordFill(gamePlayerId: string) {
  await db.insert(trades).values({ gamePlayerId, status: 'executed' });
}

// POSITIVE: counting the open rows by hand, against a number of its own, is not the limit.
export async function placeWithHomemadeCap(gamePlayerId: string) {
  return db.transaction(async (tx: any) => {
    const open = await tx.select().from(trades).where(or(eq(trades.status, 'working'), eq(trades.status, 'pending')));
    if (open.length + 1 > 50) throw new Error('too many');
    await tx.insert(trades).values({ gamePlayerId, status: 'working' });
  });
}
