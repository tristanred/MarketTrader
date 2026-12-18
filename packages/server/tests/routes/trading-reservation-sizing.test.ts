import { readFileSync } from 'node:fs';
import { describe, it, expect, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OrderType, TradeDirection } from '@markettrader/shared';
import { createTestApp } from '../helpers/app.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import { MockMarketStatusProvider } from '../helpers/mock-market-status.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';

// The same table drives the trade ticket's test (frontend lib/orderTicket.ts),
// so a reservation rule changed here without the ticket fails one side or the other.
interface ReservationCase {
  name: string;
  cash?: number;
  marketClosed?: boolean;
  shares?: { held: number; inOrders: number };
  order: {
    direction: TradeDirection;
    orderType: OrderType;
    limitPrice?: number;
    stopPrice?: number;
    takeProfitPrice?: number;
    stopLossPrice?: number;
  };
  unitPrice?: number;
  maxQuantity: number;
}
interface BracketExitCase {
  name: string;
  order: ReservationCase['order'];
  refused: 'takeProfitPrice' | 'stopLossPrice' | null;
  status?: 400 | 422;
}
interface StopPriceCase {
  name: string;
  order: ReservationCase['order'];
  refused: boolean;
}
interface ReservationTable {
  quote: number;
  cash: number;
  cases: ReservationCase[];
  bracketExits: { cases: BracketExitCase[] };
  stopPrices: { cases: StopPriceCase[] };
}

const table = JSON.parse(
  readFileSync(
    new URL('../../../shared/fixtures/order-reservation-cases.json', import.meta.url),
    'utf8',
  ),
) as ReservationTable;

const apps: FastifyInstance[] = [];
afterAll(async () => {
  await Promise.all(apps.map((a) => a.close()));
});

// Pending mode throughout, so a case can buy its shares while the market is
// open and then close it before placing the order under test.
async function appFor(): Promise<{
  app: FastifyInstance;
  marketStatus: MockMarketStatusProvider;
  provider: MockStockProvider;
}> {
  const provider = new MockStockProvider();
  provider.setQuote('AAPL', { price: table.quote });
  const marketStatus = new MockMarketStatusProvider();
  marketStatus.setResult({ state: 'REGULAR' });
  const app = await createTestApp(provider, marketStatus, {
    runtimeConfig: RuntimeConfig.fromEnvironment({ MARKET_HOURS_MODE: 'pending' }),
  });
  apps.push(app);
  return { app, marketStatus, provider };
}

async function playerIn(app: FastifyInstance, username: string, cash: number) {
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { username, password: 'password123' },
  });
  const token = reg.json<{ token: string }>().token;
  const game = await app.inject({
    method: 'POST',
    url: '/games',
    headers: { Authorization: `Bearer ${token}` },
    payload: {
      name: 'sizing',
      startDate: '2020-01-01T00:00:00.000Z',
      endDate: '2099-01-01T00:00:00.000Z',
      startingBalance: cash,
      allowLimitOrders: true,
      allowStopOrders: true,
      allowBracketOrders: true,
      allowGTC: true,
    },
  });
  const gameId = game.json<{ id: string }>().id;
  const place = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: `/games/${gameId}/trades`,
      headers: { Authorization: `Bearer ${token}` },
      payload: { symbol: 'AAPL', ...payload },
    });
  const portfolio = async () =>
    (
      await app.inject({
        method: 'GET',
        url: `/games/${gameId}/portfolio`,
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json<{ cashBalance: number; reservedCash: number; holdings: Array<{ reservedQuantity: number }> }>();
  return { place, portfolio };
}

describe('what the server reserves, per order type (shared with the trade ticket)', () => {
  table.cases.forEach((c, i) => {
    it(c.name, async () => {
      const { app, marketStatus } = await appFor();
      const cash = c.cash ?? table.cash;
      const { place, portfolio } = await playerIn(app, `sizing-${i}`, cash);

      if (c.shares) {
        expect((await place({ direction: 'buy', quantity: c.shares.held })).statusCode).toBe(201);
        // A limit sell far above the quote never triggers, so its shares stay held.
        const holding = await place({
          direction: 'sell',
          quantity: c.shares.inOrders,
          orderType: 'limit',
          limitPrice: table.quote * 10,
        });
        expect(holding.statusCode).toBe(202);
      }
      if (c.marketClosed === true) marketStatus.setResult({ state: 'CLOSED' });

      const over = await place({ ...c.order, quantity: c.maxQuantity + 1 });
      expect(over.statusCode).toBe(422);
      expect(over.json<{ code: string }>().code).toBe(
        c.order.direction === 'buy' ? 'INSUFFICIENT_FUNDS' : 'INSUFFICIENT_SHARES',
      );

      const atMax = await place({ ...c.order, quantity: c.maxQuantity });
      // Filled now only for a market order while the market is open; anything
      // else rests or queues, which is what the reservedCash check below relies on.
      const fillsNow = c.order.orderType === 'market' && c.marketClosed !== true;
      expect(atMax.statusCode).toBe(fillsNow ? 201 : 202);
      if (c.marketClosed === true) expect(atMax.json()).toHaveProperty('pending');

      if (c.order.direction === 'buy') {
        const spent = (c.unitPrice ?? Number.NaN) * c.maxQuantity;
        const after = await portfolio();
        expect(after.cashBalance).toBeCloseTo(cash - spent, 9);
        expect(after.reservedCash).toBeCloseTo(atMax.statusCode === 202 ? spent : 0, 9);
      }
    });
  });
});

describe('an optional bracket entry limit', () => {
  it('is refused when it is not positive, before anything is reserved', async () => {
    const { app } = await appFor();
    const { place, portfolio } = await playerIn(app, 'sizing-entry', table.cash);

    const res = await place({
      direction: 'buy',
      quantity: 1,
      orderType: 'bracket',
      limitPrice: 0,
      takeProfitPrice: 150,
      stopLossPrice: 50,
    });

    expect(res.statusCode).toBe(400);
    expect((await portfolio()).cashBalance).toBe(table.cash);
  });
});

describe("a bracket's exits, judged against its entry (shared with the trade ticket)", () => {
  table.bracketExits.cases.forEach((c, i) => {
    it(c.name, async () => {
      const { app } = await appFor();
      const { place, portfolio } = await playerIn(app, `exits-${i}`, table.cash);
      if (c.order.direction === 'sell') {
        expect((await place({ direction: 'buy', quantity: 10 })).statusCode).toBe(201);
      }
      const before = await portfolio();

      const res = await place({ ...c.order, quantity: 1 });

      if (c.refused === null) {
        expect(res.statusCode, res.body).toBe(202);
        return;
      }
      expect(res.statusCode, res.body).toBe(c.status);
      if (c.status === 422) expect(res.json<{ code: string }>().code).toBe('INVALID_ORDER');
      expect(res.body).toContain(c.refused);
      expect(await portfolio()).toEqual(before);
    });
  });

  it('refuses a market-entry sell bracket when no quote can be had, as it does a buy', async () => {
    const { app, provider } = await appFor();
    const { place, portfolio } = await playerIn(app, 'exits-no-quote', table.cash);
    expect((await place({ direction: 'buy', quantity: 10 })).statusCode).toBe(201);
    const holds = async () => {
      const p = await portfolio();
      return { cash: p.cashBalance, reservedCash: p.reservedCash, reservedShares: p.holdings[0]?.reservedQuantity };
    };
    const before = await holds();
    provider.setError('AAPL', 'PROVIDER_ERROR');

    for (const direction of ['buy', 'sell'] as const) {
      const exits = direction === 'buy' ? { takeProfitPrice: 150, stopLossPrice: 50 } : { takeProfitPrice: 50, stopLossPrice: 150 };
      const res = await place({ direction, quantity: 1, orderType: 'bracket', ...exits });
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json<{ code: string }>().code).toBe('INVALID_ORDER');
    }
    expect(await holds()).toEqual(before);
  });
});

describe('where a stop may rest, judged against the quote (shared with the trade ticket)', () => {
  table.stopPrices.cases.forEach((c, i) => {
    it(c.name, async () => {
      const { app } = await appFor();
      const { place, portfolio } = await playerIn(app, `stops-${i}`, table.cash);
      if (c.order.direction === 'sell') {
        expect((await place({ direction: 'buy', quantity: 10 })).statusCode).toBe(201);
      }
      const before = await portfolio();

      const res = await place({ ...c.order, quantity: 1 });

      if (!c.refused) {
        expect(res.statusCode, res.body).toBe(202);
        return;
      }
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json<{ code: string }>().code).toBe('INVALID_ORDER');
      expect(res.body).toContain('stopPrice');
      expect(await portfolio()).toEqual(before);
    });
  });

  it('refuses a stop when no quote can be had to judge it, and holds nothing', async () => {
    const { app, provider } = await appFor();
    const { place, portfolio } = await playerIn(app, 'stops-no-quote', table.cash);
    expect((await place({ direction: 'buy', quantity: 10 })).statusCode).toBe(201);
    const holds = async () => {
      const p = await portfolio();
      return { cash: p.cashBalance, reservedCash: p.reservedCash, reservedShares: p.holdings[0]?.reservedQuantity };
    };
    const before = await holds();
    provider.setError('AAPL', 'PROVIDER_ERROR');

    for (const order of [
      { direction: 'buy', orderType: 'stop', stopPrice: 125 },
      { direction: 'sell', orderType: 'stop', stopPrice: 80 },
      { direction: 'buy', orderType: 'stop_limit', stopPrice: 125, limitPrice: 130 },
    ]) {
      const res = await place({ ...order, quantity: 1 });
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json<{ code: string }>().code).toBe('INVALID_ORDER');
    }
    expect(await holds()).toEqual(before);
  });

  it('still rests a limit order when no quote can be had: it names its own price', async () => {
    const { app, provider } = await appFor();
    const { place } = await playerIn(app, 'limit-no-quote', table.cash);
    provider.setError('AAPL', 'PROVIDER_ERROR');

    const res = await place({ direction: 'buy', orderType: 'limit', limitPrice: 80, quantity: 1 });

    expect(res.statusCode, res.body).toBe(202);
  });
});
