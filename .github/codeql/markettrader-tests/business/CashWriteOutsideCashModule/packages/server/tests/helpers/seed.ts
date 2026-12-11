import { eq } from 'drizzle-orm';
import { schema } from '../../src/db/index.js';

// NEGATIVE: tests set whatever balance they need; only packages/server/src is in scope.
export async function drain(db: any, gamePlayerId: string) {
  await db.update(schema.gamePlayers).set({ cashBalance: 0 }).where(eq(schema.gamePlayers.id, gamePlayerId));
}
