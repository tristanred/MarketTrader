import { schema } from '../../src/db/index.js';

// NEGATIVE: tests seed whatever state they need, including broken ones; only packages/server/src is in scope.
export async function seedHolding(db: any, gamePlayerId: string) {
  await db.insert(schema.portfolios).values({ gamePlayerId, symbol: 'AAPL', quantity: 10, avgCostBasis: 100 });
}
