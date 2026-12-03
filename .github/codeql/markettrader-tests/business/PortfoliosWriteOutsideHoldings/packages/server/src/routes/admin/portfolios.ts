import { and, eq, sql } from 'drizzle-orm';
import { schema } from '../../db/index.js';
import { removeAvailableShares } from '../../services/holdings.js';

declare const db: any;
declare const app: any;
const { portfolios, gamePlayers } = schema;

// POSITIVE x3: the old admin adjust — update, delete and insert, straight on the table.
app.post('/admin/players/:playerId/holdings', {}, async (request: any) => {
  await db.transaction(async (tx: any) => {
    await tx.update(portfolios).set({ quantity: sql`${portfolios.quantity} - ${1}` }).where(eq(portfolios.id, 'x'));
    await tx.delete(portfolios).where(eq(portfolios.id, 'x'));
    await tx.insert(portfolios).values({ gamePlayerId: request.params.playerId, symbol: 'AAPL', quantity: 1, avgCostBasis: 1 });
  });
});

// POSITIVE: schema.portfolios spelling, outside any transaction.
app.delete('/admin/players/:playerId/holdings', {}, async (request: any) => {
  await db.delete(schema.portfolios).where(eq(schema.portfolios.gamePlayerId, request.params.playerId));
});

// NEGATIVE: reads are free; other tables are other queries' business.
app.get('/admin/players/:playerId/portfolio', {}, async (request: any) => {
  const rows = await db.select().from(portfolios).where(eq(portfolios.gamePlayerId, request.params.playerId));
  await db.update(gamePlayers).set({ cashBalance: sql`${gamePlayers.cashBalance} + ${1}` }).where(eq(gamePlayers.id, 'x'));
  return rows;
});

// NEGATIVE: the write goes through the holdings module.
app.post('/admin/players/:playerId/holdings/remove', {}, async (request: any) => {
  await db.transaction(async (tx: any) => {
    await removeAvailableShares(tx, { gamePlayerId: request.params.playerId, symbol: 'AAPL' }, 1);
  });
});

// NEGATIVE: a Map named like the table is not a Drizzle write.
export function notDrizzle(cache: { delete(k: string): void }) {
  cache.delete('portfolios');
  return and();
}
