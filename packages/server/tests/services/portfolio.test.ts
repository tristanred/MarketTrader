import { describe, it, expect } from 'vitest';
import type { StockQuote } from '@markettrader/shared';
import { createTestDb } from '../helpers/app.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import { loadPlayerPortfolio } from '../../src/services/portfolio.js';
import { schema } from '../../src/db/index.js';

type Db = Awaited<ReturnType<typeof createTestDb>>;

const CASH = 1_000;

/** One player holding 10 shares of `symbol` at a $50 cost basis. */
async function seedHolding(symbol: string): Promise<{ db: Db; gamePlayerId: string }> {
  const db = await createTestDb();
  const [user] = await db
    .insert(schema.users)
    .values({ username: `pf_${Math.random().toString(36).slice(2, 10)}`, passwordHash: 'x' })
    .returning({ id: schema.users.id });
  if (!user) throw new Error('seed user');
  const [game] = await db
    .insert(schema.games)
    .values({
      name: 'portfolio',
      startDate: '2020-01-01T00:00:00.000Z',
      endDate: '2099-01-01T00:00:00.000Z',
      startingBalance: CASH,
      status: 'active',
      createdBy: user.id,
    })
    .returning({ id: schema.games.id });
  if (!game) throw new Error('seed game');
  const [gp] = await db
    .insert(schema.gamePlayers)
    .values({ gameId: game.id, userId: user.id, cashBalance: CASH })
    .returning({ id: schema.gamePlayers.id });
  if (!gp) throw new Error('seed gp');
  await db.insert(schema.portfolios).values({ gamePlayerId: gp.id, symbol, quantity: 10, avgCostBasis: 50 });
  return { db, gamePlayerId: gp.id };
}

describe('loadPlayerPortfolio price status', () => {
  it('prices a fresh quote as live', async () => {
    const { db, gamePlayerId } = await seedHolding('AAPL');
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 60 });

    const { holdings, totalValue } = await loadPlayerPortfolio(db, provider, gamePlayerId, CASH);

    expect(holdings[0]).toMatchObject({
      priceStatus: 'live',
      currentPrice: 60,
      marketValue: 600,
      unrealizedPnL: 100,
      unrealizedPnLPercent: 20,
    });
    expect(totalValue).toBe(CASH + 600);
  });

  it('prices a stale quote as delayed, and still values the holding at it', async () => {
    const { db, gamePlayerId } = await seedHolding('AAPL');
    const provider = new MockStockProvider();
    provider.setStale('AAPL', 30_000, { price: 40 });

    const { holdings, totalValue } = await loadPlayerPortfolio(db, provider, gamePlayerId, CASH);

    expect(holdings[0]).toMatchObject({
      priceStatus: 'delayed',
      currentPrice: 40,
      marketValue: 400,
      unrealizedPnL: -100,
      unrealizedPnLPercent: -20,
    });
    expect(totalValue).toBe(CASH + 400);
  });

  it.each(['PROVIDER_ERROR', 'RATE_LIMITED', 'SYMBOL_NOT_FOUND'] as const)(
    'carries the holding at cost, marked unavailable, when the quote fails with %s',
    async (code) => {
      const { db, gamePlayerId } = await seedHolding('AAPL');
      const provider = new MockStockProvider();
      provider.setError('AAPL', code);

      const { holdings, totalValue } = await loadPlayerPortfolio(db, provider, gamePlayerId, CASH);

      expect(holdings[0]).toMatchObject({
        priceStatus: 'unavailable',
        currentPrice: 50,
        marketValue: 500,
        unrealizedPnL: 0,
        unrealizedPnLPercent: 0,
      });
      expect(totalValue).toBe(CASH + 500);
    },
  );

  it('lets an error that is not a provider failure propagate', async () => {
    const { db, gamePlayerId } = await seedHolding('AAPL');
    const provider = new MockStockProvider();
    provider.getQuote = async (): Promise<StockQuote> => {
      throw new TypeError('a bug, not a missing quote');
    };

    await expect(loadPlayerPortfolio(db, provider, gamePlayerId, CASH)).rejects.toThrow(TypeError);
  });
});
