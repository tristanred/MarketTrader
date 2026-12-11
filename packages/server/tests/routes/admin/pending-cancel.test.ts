import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../../../src/db/index.js';
import { schema } from '../../../src/db/index.js';
import { createTestAppWithDb, registerAdmin } from '../../helpers/app.js';
import { MockStockProvider } from '../../helpers/mock-provider.js';
import {
  reservePendingTrade,
} from '../../../src/services/pending-trade.js';
import { OpenOrderNotFoundError, cancelOpenOrder } from '../../../src/services/order-lifecycle.js';

const START = 10_000;

/**
 * An admin cancelling a market-closed (`pending`) order must release whatever
 * the order reserved, exactly as the player's own cancel does. Both admin
 * routes used to flip the row themselves and only ever refunded a buy's cash,
 * so a cancelled sell lost its shares for good.
 */
describe('admin cancel of a pending order', () => {
  let app: FastifyInstance;
  let db: Db;
  let adminToken: string;
  let symbolSeq = 0;

  beforeAll(async () => {
    const provider = new MockStockProvider();
    const built = await createTestAppWithDb(provider);
    app = built.app;
    db = built.db as unknown as Db;
    adminToken = (await registerAdmin(app, `admin-${Math.random().toString(36).slice(2)}`)).token;
  });

  afterAll(async () => {
    await app.close();
  });

  const auth = () => ({ Authorization: `Bearer ${adminToken}` });

  async function newGame(): Promise<{ gameId: string; gamePlayerId: string }> {
    const res = await app.inject({
      method: 'POST',
      url: '/games',
      headers: auth(),
      payload: {
        name: `pending-cancel-${Math.random().toString(36).slice(2)}`,
        startDate: '2020-01-01T00:00:00.000Z',
        endDate: '2099-01-01T00:00:00.000Z',
        startingBalance: START,
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const gameId = res.json<{ id: string }>().id;
    const [player] = await db
      .select({ id: schema.gamePlayers.id })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, gameId))
      .limit(1);
    return { gameId, gamePlayerId: player!.id };
  }

  async function seedHolding(gamePlayerId: string, symbol: string, quantity: number, avgCostBasis: number) {
    await db.insert(schema.portfolios).values({ gamePlayerId, symbol, quantity, avgCostBasis });
  }

  async function holdingOf(gamePlayerId: string, symbol: string) {
    const [row] = await db
      .select()
      .from(schema.portfolios)
      .where(and(eq(schema.portfolios.gamePlayerId, gamePlayerId), eq(schema.portfolios.symbol, symbol)))
      .limit(1);
    return row;
  }

  async function cashOf(gamePlayerId: string): Promise<number> {
    const [row] = await db
      .select({ cash: schema.gamePlayers.cashBalance })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.id, gamePlayerId));
    return Number(row!.cash);
  }

  async function tradeOf(id: string) {
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, id)).limit(1);
    return row!;
  }

  const nextSymbol = () => `PC${String.fromCharCode(65 + symbolSeq++)}`;

  describe('DELETE /admin/trades/:id', () => {
    it('gives a pending sell its shares back', async () => {
      const { gamePlayerId } = await newGame();
      const symbol = nextSymbol();
      await seedHolding(gamePlayerId, symbol, 10, 50);
      const pending = await reservePendingTrade(db, {
        gamePlayerId,
        symbol,
        direction: 'sell',
        quantity: 10,
        reservedPrice: 60,
      });

      const res = await app.inject({ method: 'DELETE', url: `/admin/trades/${pending.id}`, headers: auth() });

      expect(res.statusCode, res.body).toBe(204);
      expect((await holdingOf(gamePlayerId, symbol))?.quantity).toBe(10);
      expect(await cashOf(gamePlayerId)).toBe(START);
      const row = await tradeOf(pending.id);
      expect(row.status).toBe('cancelled');
      expect(row.cancelReason).toBe('admin_cancel');
      expect(row.cancelledAt).not.toBeNull();
    });

    it('refunds a pending buy', async () => {
      const { gamePlayerId } = await newGame();
      const pending = await reservePendingTrade(db, {
        gamePlayerId,
        symbol: nextSymbol(),
        direction: 'buy',
        quantity: 4,
        reservedPrice: 100,
      });
      expect(await cashOf(gamePlayerId)).toBe(START - 400);

      const res = await app.inject({ method: 'DELETE', url: `/admin/trades/${pending.id}`, headers: auth() });

      expect(res.statusCode, res.body).toBe(204);
      expect(await cashOf(gamePlayerId)).toBe(START);
      expect((await tradeOf(pending.id)).cancelReason).toBe('admin_cancel');
    });

    it('refuses an order that is already cancelled and releases nothing twice', async () => {
      const { gamePlayerId } = await newGame();
      const pending = await reservePendingTrade(db, {
        gamePlayerId,
        symbol: nextSymbol(),
        direction: 'buy',
        quantity: 4,
        reservedPrice: 100,
      });
      await cancelOpenOrder(db, { gamePlayerId, tradeId: pending.id, reason: 'USER_CANCELLED' });

      const res = await app.inject({ method: 'DELETE', url: `/admin/trades/${pending.id}`, headers: auth() });

      expect(res.statusCode).toBe(409);
      expect(await cashOf(gamePlayerId)).toBe(START);
    });
  });

  describe('POST /admin/games/:id/cancel-working-orders', () => {
    it('releases pending sells and pending buys alike', async () => {
      const { gameId, gamePlayerId } = await newGame();
      const held = nextSymbol();
      await seedHolding(gamePlayerId, held, 8, 20);
      const sell = await reservePendingTrade(db, {
        gamePlayerId,
        symbol: held,
        direction: 'sell',
        quantity: 5,
        reservedPrice: 25,
      });
      const buy = await reservePendingTrade(db, {
        gamePlayerId,
        symbol: nextSymbol(),
        direction: 'buy',
        quantity: 2,
        reservedPrice: 100,
      });

      const res = await app.inject({
        method: 'POST',
        url: `/admin/games/${gameId}/cancel-working-orders`,
        headers: auth(),
      });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json<{ cancelled: number }>().cancelled).toBe(2);
      expect((await holdingOf(gamePlayerId, held))?.quantity).toBe(8);
      expect(await cashOf(gamePlayerId)).toBe(START);
      for (const id of [sell.id, buy.id]) {
        const row = await tradeOf(id);
        expect(row.status).toBe('cancelled');
        expect(row.cancelReason).toBe('admin_bulk_cancel');
      }
    });
  });

  describe('cancelPendingTrade', () => {
    it('records USER_CANCELLED by default', async () => {
      const { gamePlayerId } = await newGame();
      const pending = await reservePendingTrade(db, {
        gamePlayerId,
        symbol: nextSymbol(),
        direction: 'buy',
        quantity: 1,
        reservedPrice: 10,
      });

      await cancelOpenOrder(db, { gamePlayerId, tradeId: pending.id, reason: 'USER_CANCELLED' });

      expect((await tradeOf(pending.id)).cancelReason).toBe('USER_CANCELLED');
    });

    it('throws when the order is no longer pending', async () => {
      const { gamePlayerId } = await newGame();
      const pending = await reservePendingTrade(db, {
        gamePlayerId,
        symbol: nextSymbol(),
        direction: 'buy',
        quantity: 1,
        reservedPrice: 10,
      });
      await cancelOpenOrder(db, { gamePlayerId, tradeId: pending.id, reason: 'admin_cancel' });

      await expect(cancelOpenOrder(db, { gamePlayerId, tradeId: pending.id, reason: 'admin_cancel' })).rejects.toBeInstanceOf(
        OpenOrderNotFoundError,
      );
    });
  });
});
