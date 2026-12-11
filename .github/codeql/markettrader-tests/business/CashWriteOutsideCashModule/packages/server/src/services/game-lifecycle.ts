import { eq } from 'drizzle-orm';
import { schema } from '../db/index.js';
import { resetGameCash } from './cash.js';

const { gamePlayers } = schema;

export class GameLifecycle {
  constructor(private readonly db: any) {}

  // NEGATIVE: a new seat's first balance is an insert.
  async join(gameId: string, userId: string, startingBalance: number) {
    await this.db.insert(gamePlayers).values({ gameId, userId, cashBalance: startingBalance });
  }

  // NEGATIVE: the reset restores the balance through services/cash.ts.
  async reset(gameId: string, startingBalance: number) {
    await this.db.transaction(async (tx: any) => {
      await resetGameCash(tx, gameId, startingBalance);
    });
  }

  // POSITIVE: the same reset written inline, outside the cash module.
  async resetInline(gameId: string, startingBalance: number) {
    await this.db.transaction(async (tx: any) => {
      await tx.update(gamePlayers).set({ cashBalance: startingBalance }).where(eq(gamePlayers.gameId, gameId));
    });
  }
}
