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
interface ReservationTable {
  quote: number;
  cash: number;
  cases: ReservationCase[];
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

async function appFor(marketClosed: boolean): Promise<FastifyInstance> {
  const provider = new MockStockProvider();
  provider.setQuote('AAPL', { price: table.quote });
  const marketStatus = new MockMarketStatusProvider();
  marketStatus.setResult({ state: marketClosed ? 'CLOSED' : 'REGULAR' });
  const app = await createTestApp(provider, marketStatus, {
    runtimeConfig: RuntimeConfig.fromEnvironment({
      MARKET_HOURS_MODE: marketClosed ? 'pending' : 'instant',
    }),
  });
  apps.push(app);
  return app;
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
    ).json<{ cashBalance: number; reservedCash: number }>();
  return { place, portfolio };
}

describe('what the server reserves, per order type (shared with the trade ticket)', () => {
  table.cases.forEach((c, i) => {
    it(c.name, async () => {
      const app = await appFor(c.marketClosed === true);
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

      const over = await place({ ...c.order, quantity: c.maxQuantity + 1 });
      expect(over.statusCode).toBe(422);
      expect(over.json<{ code: string }>().code).toBe(
        c.order.direction === 'buy' ? 'INSUFFICIENT_FUNDS' : 'INSUFFICIENT_SHARES',
      );

      const atMax = await place({ ...c.order, quantity: c.maxQuantity });
      expect([201, 202]).toContain(atMax.statusCode);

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
    const app = await appFor(false);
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
