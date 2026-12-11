import { eq } from 'drizzle-orm';
import { schema } from '../db/index.js';

const { gamePlayers } = schema;

export class GameLifecycle {
  constructor(private readonly db: any) {}

  // POSITIVE: GameLifecycle.reset is no longer allowlisted; it restores the
  // starting balance through resetGameCash in services/cash.ts, not inline.
  async reset(gameId: string) {
    const [game] = await this.db.select().from(schema.games).where(eq(schema.games.id, gameId));
    await this.db.transaction(async (tx: any) => {
      if (game) {
        await tx.update(gamePlayers).set({ cashBalance: Number(game.startingBalance) }).where(eq(gamePlayers.gameId, gameId));
      }
    });
  }

  // POSITIVE: an absolute write derived from an earlier read, in another lifecycle method.
  async resetWithBonus(gameId: string, playerId: string) {
    const [p] = await this.db.select().from(gamePlayers).where(eq(gamePlayers.id, playerId));
    await this.db.transaction(async (tx: any) => {
      await tx.update(gamePlayers).set({ cashBalance: Number(p.cashBalance) + 1 }).where(eq(gamePlayers.gameId, gameId));
    });
  }
}
