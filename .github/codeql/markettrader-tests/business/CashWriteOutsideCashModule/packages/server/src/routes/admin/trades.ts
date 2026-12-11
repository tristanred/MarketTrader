import { eq } from 'drizzle-orm';
import { schema } from '../../db/index.js';

declare const db: any;
const { gamePlayers } = schema;

// POSITIVE: an absolute write from a route, payload built in a variable.
export async function editPrice(id: string, newCash: number) {
  const patch = { cashBalance: newCash };
  await db.transaction(async (tx: any) => {
    await tx.update(gamePlayers).set(patch).where(eq(gamePlayers.id, id));
  });
}

// NEGATIVE: the first balance of a new seat is an insert, not covered here.
export async function join(gameId: string, userId: string) {
  await db.insert(gamePlayers).values({ gameId, userId, cashBalance: 10000 });
}
