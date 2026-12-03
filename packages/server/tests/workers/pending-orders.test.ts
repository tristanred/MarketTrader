import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb } from '../helpers/app.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import { MockMarketStatusProvider } from '../helpers/mock-market-status.js';
import { runPendingOrdersTick } from '../../src/workers/pending-orders.js';
import { reservePendingTrade } from '../../src/services/pending-trade.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { schema } from '../../src/db/index.js';
import type { Db } from '../../src/db/index.js';
import type { MarketState } from '@markettrader/shared';

// Tuesday 2026-12-08 19:50 ET: late after-hours, two days after the 23/5 launch.
const NOW = new Date('2026-12-09T00:50:00Z');
const AFTER_HOURS_PRINT = {
  price: 105,
  priceAt: '2026-12-09T00:30:00.000Z',
  priceSession: 'POST' as const,
};
const REGULAR_CLOSE = {
  price: 100,
  priceAt: '2026-12-08T21:04:00.000Z',
  priceSession: 'REGULAR' as const,
};

async function seedPendingBuy(): Promise<{ db: Db; tradeId: string }> {
  const db = await createTestDb();
  const [user] = await db
    .insert(schema.users)
    .values({ username: `u_${Math.random().toString(36).slice(2, 10)}`, passwordHash: 'x' })
    .returning({ id: schema.users.id });
  const [game] = await db
    .insert(schema.games)
    .values({
      name: 'g',
      startDate: '2020-01-01T00:00:00.000Z',
      endDate: '2099-01-01T00:00:00.000Z',
      startingBalance: 10000,
      status: 'active',
      createdBy: user!.id,
    })
    .returning({ id: schema.games.id });
  const [gp] = await db
    .insert(schema.gamePlayers)
    .values({ gameId: game!.id, userId: user!.id, cashBalance: 10000 })
    .returning({ id: schema.gamePlayers.id });
  const pending = await reservePendingTrade(db, {
    gamePlayerId: gp!.id,
    symbol: 'AAPL',
    direction: 'buy',
    quantity: 1,
    reservedPrice: 100,
  });
  return { db, tradeId: pending.id };
}

describe('runPendingOrdersTick — market-hours gating', () => {
  let db: Db;
  let tradeId: string;
  let provider: MockStockProvider;
  let marketStatus: MockMarketStatusProvider;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    ({ db, tradeId } = await seedPendingBuy());
    provider = new MockStockProvider();
    provider.setQuote('AAPL', AFTER_HOURS_PRINT);
    marketStatus = new MockMarketStatusProvider();
  });

  afterEach(async () => {
    // The in-memory database is shared across this file's tests.
    await db.delete(schema.trades);
    vi.useRealTimers();
  });

  async function statusAfterTick(
    state: MarketState | 'error',
    includeExtended: boolean,
    includeOvernight = false,
  ) {
    if (state === 'error') marketStatus.setError('PROVIDER_ERROR');
    else marketStatus.setResult({ state });
    await runPendingOrdersTick({
      db,
      provider,
      marketStatusProvider: marketStatus,
      config: RuntimeConfig.fromEnvironment({
        MARKET_HOURS_INCLUDE_EXTENDED: includeExtended,
        MARKET_HOURS_INCLUDE_OVERNIGHT: includeOvernight,
      }),
    });
    const [row] = await db
      .select({ status: schema.trades.status })
      .from(schema.trades)
      .where(eq(schema.trades.id, tradeId));
    return row?.status;
  }

  it('settles a queued order during the regular session', async () => {
    expect(await statusAfterTick('REGULAR', false)).toBe('executed');
  });

  it('leaves it queued while the market is closed', async () => {
    expect(await statusAfterTick('CLOSED', true)).toBe('pending');
  });

  it('leaves it queued when the market state cannot be determined', async () => {
    expect(await statusAfterTick('error', true)).toBe('pending');
  });

  it('leaves it queued after hours when extended hours do not count as open', async () => {
    expect(await statusAfterTick('POST', false)).toBe('pending');
  });

  it('settles it after hours at a price printed this session', async () => {
    expect(await statusAfterTick('POST', true)).toBe('executed');
  });

  it('leaves it queued after hours when the only price is the regular close', async () => {
    provider.setQuote('AAPL', REGULAR_CLOSE);
    expect(await statusAfterTick('POST', true)).toBe('pending');
  });

  describe('at night', () => {
    beforeEach(() => {
      // Tuesday 22:00 ET, with a price printed fifteen minutes earlier.
      vi.setSystemTime(new Date('2026-12-09T03:00:00Z'));
      provider.setQuote('AAPL', {
        price: 107,
        priceAt: '2026-12-09T02:45:00.000Z',
        priceSession: 'OVERNIGHT',
      });
    });

    it('leaves it queued while night trading is off', async () => {
      expect(await statusAfterTick('OVERNIGHT', true)).toBe('pending');
    });

    it('settles it at a night price when night trading is on', async () => {
      expect(await statusAfterTick('OVERNIGHT', true, true)).toBe('executed');
    });
  });
});
