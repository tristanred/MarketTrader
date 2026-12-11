import { eq } from 'drizzle-orm';
import { schema } from '../db/index.js';

const { gamePlayers } = schema;

export class GameLifecycle {
  constructor(private readonly db: any) {}

  // NEGATIVE (allowlisted): reset restores the starting balance read from the game row,
  // inside a transaction callback nested in the method.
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

  // POSITIVE: the starting balance written absolutely by a lifecycle method other than reset.
  async rejoin(gameId: string) {
    const [game] = await this.db.select().from(schema.games).where(eq(schema.games.id, gameId));
    await this.db.update(gamePlayers).set({ cashBalance: Number(game.startingBalance) }).where(eq(gamePlayers.gameId, gameId));
  }
}

export class OtherService {
  constructor(private readonly db: any) {}

  // POSITIVE: a method named reset outside GameLifecycle is not allowlisted.
  async reset(gameId: string) {
    const [game] = await this.db.select().from(schema.games).where(eq(schema.games.id, gameId));
    await this.db.update(gamePlayers).set({ cashBalance: Number(game.startingBalance) }).where(eq(gamePlayers.gameId, gameId));
  }
}
