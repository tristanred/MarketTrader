import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { MarketStatusResult } from '@markettrader/shared';
import { createTestDb } from '../helpers/app.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import { MockMarketStatusProvider } from '../helpers/mock-market-status.js';
import { runPendingOrdersTick } from '../../src/workers/pending-orders.js';
import { reservePendingTrade } from '../../src/services/pending-trade.js';
import { placeWorkingOrder } from '../../src/services/working-order.js';
import { GameLifecycle } from '../../src/services/game-lifecycle.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { EventBus } from '../../src/events/bus.js';
import { schema } from '../../src/db/index.js';
import type { Db } from '../../src/db/index.js';

// Tuesday 2026-12-08: after-hours opened at 16:00 ET, the night session at 21:00 ET.
const AFTER_HOURS: Partial<MarketStatusResult> = { state: 'POST', sessionStart: '2026-12-08T21:00:00.000Z' };
const NIGHT: Partial<MarketStatusResult> = { state: 'OVERNIGHT', sessionStart: '2026-12-09T02:00:00.000Z' };
const AFTER_HOURS_PRINT = {
  price: 105,
  priceAt: '2026-12-09T00:30:00.000Z',
  priceSession: 'POST' as const,
};
// Yahoo stamps the closing print a few minutes after 16:00 ET.
const REGULAR_CLOSE = {
  price: 100,
  priceAt: '2026-12-08T21:04:00.000Z',
  priceSession: 'REGULAR' as const,
};
const NIGHT_PRINT = {
  price: 107,
  priceAt: '2026-12-09T02:45:00.000Z',
  priceSession: 'OVERNIGHT' as const,
};

/** The sweep fills outside the regular session only at a price printed in the session that is open. */
describe('runPendingOrdersTick — which session a fill may happen in', () => {
  let db: Db;
  let gamePlayerId: string;
  let provider: MockStockProvider;
  let marketStatus: MockMarketStatusProvider;

  beforeEach(async () => {
    db = (await createTestDb()) as unknown as Db;
    const [user] = await db
      .insert(schema.users)
      .values({ username: `sess_${Math.random().toString(36).slice(2, 10)}`, passwordHash: 'x' })
      .returning({ id: schema.users.id });
    const [game] = await db
      .insert(schema.games)
      .values({
        name: 'sessions',
        startDate: '2020-01-01T00:00:00.000Z',
        endDate: '2099-01-01T00:00:00.000Z',
        startingBalance: 10_000,
        status: 'active',
        createdBy: user!.id,
      })
      .returning({ id: schema.games.id });
    const [gp] = await db
      .insert(schema.gamePlayers)
      .values({ gameId: game!.id, userId: user!.id, cashBalance: 10_000 })
      .returning({ id: schema.gamePlayers.id });
    gamePlayerId = gp!.id;
    provider = new MockStockProvider();
    provider.setQuote('AAPL', AFTER_HOURS_PRINT);
    marketStatus = new MockMarketStatusProvider();
  });

  afterEach(async () => {
    // The file's tests share one in-memory database.
    await db.delete(schema.trades);
  });

  async function queueBuy(): Promise<string> {
    const pending = await reservePendingTrade(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 1,
      reservedPrice: 100,
    });
    return pending.id;
  }

  async function tick(
    status: Partial<MarketStatusResult> | 'error',
    options: { extended: boolean; overnight?: boolean },
  ): Promise<void> {
    if (status === 'error') marketStatus.setError('PROVIDER_ERROR');
    else marketStatus.setResult(status);
    const config = RuntimeConfig.fromEnvironment({
      MARKET_HOURS_INCLUDE_EXTENDED: options.extended,
      MARKET_HOURS_INCLUDE_OVERNIGHT: options.overnight ?? false,
    });
    await runPendingOrdersTick({
      db,
      provider,
      marketStatusProvider: marketStatus,
      lifecycle: new GameLifecycle({ db, bus: new EventBus(), config }),
      config,
    });
  }

  async function orderAfterTick(
    tradeId: string,
    ...args: Parameters<typeof tick>
  ): Promise<{ status: string; price: number }> {
    await tick(...args);
    const [row] = await db
      .select({ status: schema.trades.status, price: schema.trades.price })
      .from(schema.trades)
      .where(eq(schema.trades.id, tradeId));
    return { status: row!.status, price: Number(row!.price) };
  }

  it('settles a queued order during the regular session, whatever session its price names', async () => {
    const order = await orderAfterTick(await queueBuy(), { state: 'REGULAR' }, { extended: false });

    expect(order).toEqual({ status: 'executed', price: 105 });
  });

  it('leaves it queued while the market is closed', async () => {
    expect((await orderAfterTick(await queueBuy(), { state: 'CLOSED' }, { extended: true })).status).toBe('pending');
  });

  it('leaves it queued when the market state cannot be read', async () => {
    expect((await orderAfterTick(await queueBuy(), 'error', { extended: true })).status).toBe('pending');
  });

  it('leaves it queued after hours when extended hours do not count as open', async () => {
    expect((await orderAfterTick(await queueBuy(), AFTER_HOURS, { extended: false })).status).toBe('pending');
  });

  it('settles it after hours at a price printed this session', async () => {
    const order = await orderAfterTick(await queueBuy(), AFTER_HOURS, { extended: true });

    expect(order).toEqual({ status: 'executed', price: 105 });
  });

  it('leaves it queued after hours while the only price is the regular close, then fills once the stock trades', async () => {
    provider.setQuote('AAPL', REGULAR_CLOSE);
    const tradeId = await queueBuy();
    expect((await orderAfterTick(tradeId, AFTER_HOURS, { extended: true })).status).toBe('pending');

    provider.setQuote('AAPL', AFTER_HOURS_PRINT);

    expect(await orderAfterTick(tradeId, AFTER_HOURS, { extended: true })).toEqual({ status: 'executed', price: 105 });
  });

  it('does not trigger a resting stop on the regular close after hours', async () => {
    provider.setQuote('AAPL', { price: 120 });
    const [stop] = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: 'AAPL',
      direction: 'buy',
      quantity: 1,
      orderType: 'stop',
      timeInForce: 'gtc',
      stopPrice: 130,
      referencePrice: 120,
    });
    // The close is above the stop, but it is not an after-hours price.
    provider.setQuote('AAPL', { ...REGULAR_CLOSE, price: 135 });
    expect((await orderAfterTick(stop!.id, AFTER_HOURS, { extended: true })).status).toBe('working');

    provider.setQuote('AAPL', { ...AFTER_HOURS_PRINT, price: 136 });

    expect(await orderAfterTick(stop!.id, AFTER_HOURS, { extended: true })).toEqual({ status: 'executed', price: 136 });
  });

  describe('at night', () => {
    beforeEach(() => {
      provider.setQuote('AAPL', NIGHT_PRINT);
    });

    it('leaves it queued while night trading is off', async () => {
      expect((await orderAfterTick(await queueBuy(), NIGHT, { extended: true })).status).toBe('pending');
    });

    it('settles it at a night price when night trading is on', async () => {
      const order = await orderAfterTick(await queueBuy(), NIGHT, { extended: true, overnight: true });

      expect(order).toEqual({ status: 'executed', price: 107 });
    });

    it('leaves it queued at the last after-hours price even with night trading on', async () => {
      provider.setQuote('AAPL', { price: 105, priceAt: '2026-12-09T00:59:00.000Z', priceSession: 'POST' });

      expect((await orderAfterTick(await queueBuy(), NIGHT, { extended: true, overnight: true })).status).toBe(
        'pending',
      );
    });
  });
});
