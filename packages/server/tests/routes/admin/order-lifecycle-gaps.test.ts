import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../../../src/db/index.js';
import { schema } from '../../../src/db/index.js';
import { createTestAppWithDb, registerAdmin } from '../../helpers/app.js';
import { MockStockProvider } from '../../helpers/mock-provider.js';
import { MockMarketStatusProvider } from '../../helpers/mock-market-status.js';
import { RuntimeConfig } from '../../../src/config/runtime-config.js';
import { placeWorkingOrder } from '../../../src/services/working-order.js';
import { reservePendingTrade } from '../../../src/services/pending-trade.js';
import { executeTrade, fillOpenOrder } from '../../../src/services/trade.js';
import { runPendingOrdersTick } from '../../../src/workers/pending-orders.js';
import { expireDayOrders } from '../../../src/services/order-lifecycle.js';
import { GameLifecycle } from '../../../src/services/game-lifecycle.js';
import { EventBus } from '../../../src/events/bus.js';

const START = 10_000;

/**
 * Rules of the order lifecycle that today live in one path only. Each test
 * either pins current behaviour that is an owner decision, or states the
 * intended behaviour of a defect.
 */
describe('order lifecycle — rules that live in one path only', () => {
  let app: FastifyInstance;
  let db: Db;
  let adminToken: string;
  let symbolSeq = 0;
  const provider = new MockStockProvider();

  beforeAll(async () => {
    const built = await createTestAppWithDb(provider);
    app = built.app;
    db = built.db as unknown as Db;
    adminToken = (await registerAdmin(app, `admin-${Math.random().toString(36).slice(2)}`)).token;
  });

  afterAll(async () => {
    await app.close();
  });

  const auth = () => ({ Authorization: `Bearer ${adminToken}` });
  const nextSymbol = () => `LG${String.fromCharCode(65 + symbolSeq++)}`;

  async function newGame(): Promise<{ gameId: string; gamePlayerId: string }> {
    const res = await app.inject({
      method: 'POST',
      url: '/games',
      headers: auth(),
      payload: {
        name: `lifecycle-${Math.random().toString(36).slice(2)}`,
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

  const endGame = (gameId: string) =>
    db.update(schema.games).set({ status: 'ended' }).where(eq(schema.games.id, gameId));

  async function tradeOf(id: string) {
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, id)).limit(1);
    return row!;
  }

  async function cashOf(gamePlayerId: string): Promise<number> {
    const [row] = await db
      .select({ cash: schema.gamePlayers.cashBalance })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.id, gamePlayerId));
    return Number(row!.cash);
  }

  async function holdingOf(gamePlayerId: string, symbol: string) {
    const [row] = await db
      .select()
      .from(schema.portfolios)
      .where(and(eq(schema.portfolios.gamePlayerId, gamePlayerId), eq(schema.portfolios.symbol, symbol)))
      .limit(1);
    return row;
  }

  const forceExecute = (tradeId: string, price?: number) =>
    app.inject({
      method: 'POST',
      url: `/admin/trades/${tradeId}/force-execute`,
      headers: auth(),
      payload: { price },
    });

  async function placeBracket(gamePlayerId: string, symbol: string) {
    const [entry, tp, sl] = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol,
      direction: 'buy',
      quantity: 5,
      orderType: 'bracket',
      timeInForce: 'gtc',
      limitPrice: 100,
      takeProfitPrice: 120,
      stopLossPrice: 80,
    });
    return { entry: entry!, tp: tp!, sl: sl! };
  }

  // One-cancels-other is an invariant of a bracket. It used to be applied by
  // the trigger worker only, after the fill had committed.
  it('force-executing an armed bracket leg cancels its sibling', async () => {
    const { gamePlayerId } = await newGame();
    const symbol = nextSymbol();
    const { entry, tp, sl } = await placeBracket(gamePlayerId, symbol);
    await fillOpenOrder(db, await tradeOf(entry.id), 100);

    const res = await forceExecute(tp.id, 120);
    expect(res.statusCode, res.body).toBe(200);

    const sibling = await tradeOf(sl.id);
    expect(sibling.status).toBe('cancelled');
    expect(sibling.cancelReason).toBe('OCO_SIBLING_FILLED');
  });

  // The trigger worker never fills a leg whose entry has not filled, and nor
  // may an admin: the leg would sell shares held before the bracket and
  // cancel its sibling, leaving the entry with no exits once it fills.
  it('force-executing a bracket leg whose entry has not filled is refused', async () => {
    const { gamePlayerId } = await newGame();
    const symbol = nextSymbol();
    await executeTrade(db, { gamePlayerId, symbol, direction: 'buy', quantity: 10, price: 50 });
    const { entry, tp, sl } = await placeBracket(gamePlayerId, symbol);

    const res = await forceExecute(tp.id, 120);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'bracket_entry_not_filled' });

    expect((await tradeOf(entry.id)).status).toBe('working');
    expect((await tradeOf(tp.id)).status).toBe('working');
    expect((await tradeOf(sl.id)).status).toBe('working');
    expect(await holdingOf(gamePlayerId, symbol)).toMatchObject({ quantity: 10, reservedQuantity: 0 });
  });

  // The request path refuses GAME_NOT_ACTIVE and the sweep skips games that
  // are not running; force-execute does the same.
  it('force-execute is refused in a game that is not active', async () => {
    const { gameId, gamePlayerId } = await newGame();
    const symbol = nextSymbol();
    const [order] = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol,
      direction: 'buy',
      quantity: 2,
      orderType: 'limit',
      timeInForce: 'gtc',
      limitPrice: 50,
    });
    const cashBefore = await cashOf(gamePlayerId);
    await endGame(gameId);

    const res = await forceExecute(order!.id, 50);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'game_not_active' });
    expect((await tradeOf(order!.id)).status).toBe('working');
    expect(await cashOf(gamePlayerId)).toBe(cashBefore);
  });

  // The quote is a network round-trip: a game that ends during it must not
  // get a fill, so the check is repeated inside the fill's transaction.
  it('force-execute is refused when the game ends between the check and the fill', async () => {
    const { gameId, gamePlayerId } = await newGame();
    const symbol = nextSymbol();
    const [order] = await placeWorkingOrder(db, {
      gamePlayerId, symbol, direction: 'buy', quantity: 2,
      orderType: 'limit', timeInForce: 'gtc', limitPrice: 50,
    });
    const cashBefore = await cashOf(gamePlayerId);
    const quote = vi.spyOn(provider, 'getQuote').mockImplementationOnce(async (s) => {
      await endGame(gameId);
      return { symbol: s, price: 50, change: 0, changePercent: 0, fetchedAt: new Date().toISOString() };
    });
    try {
      const res = await forceExecute(order!.id);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ error: 'game_not_active' });
    } finally {
      quote.mockRestore();
    }
    expect((await tradeOf(order!.id)).status).toBe('working');
    expect(await cashOf(gamePlayerId)).toBe(cashBefore);
  });

  it('force-execute of a leg is refused when its entry is reversed between the check and the fill', async () => {
    const { gamePlayerId } = await newGame();
    const symbol = nextSymbol();
    const { entry, tp } = await placeBracket(gamePlayerId, symbol);
    await fillOpenOrder(db, await tradeOf(entry.id), 100);
    const quote = vi.spyOn(provider, 'getQuote').mockImplementationOnce(async (s) => {
      const reversed = await app.inject({ method: 'POST', url: `/admin/trades/${entry.id}/reverse`, headers: auth() });
      expect(reversed.statusCode, reversed.body).toBe(204);
      return { symbol: s, price: 120, change: 0, changePercent: 0, fetchedAt: new Date().toISOString() };
    });
    try {
      const res = await forceExecute(tp.id);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ error: 'bracket_entry_not_filled' });
    } finally {
      quote.mockRestore();
    }
    expect((await tradeOf(tp.id)).status).toBe('working');
  });

  // Stored status lags the clock until the tick sweeps it; the dates decide.
  it('force-execute is refused in a game past its end date that is still marked active', async () => {
    const { gameId, gamePlayerId } = await newGame();
    const [order] = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol: nextSymbol(),
      direction: 'buy',
      quantity: 1,
      orderType: 'limit',
      timeInForce: 'gtc',
      limitPrice: 50,
    });
    await db.update(schema.games).set({ endDate: '2021-01-01T00:00:00.000Z' }).where(eq(schema.games.id, gameId));

    const res = await forceExecute(order!.id, 50);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'game_not_active' });
    expect((await tradeOf(order!.id)).status).toBe('working');
  });

  // An ended game holds no open orders. The game's end cancels them; the tick
  // enforces it for a game that ended without that (here, a status set by hand).
  it('the tick cancels open orders of an ended game and releases what they hold', async () => {
    const { gameId, gamePlayerId } = await newGame();
    const symbol = nextSymbol();
    await executeTrade(db, { gamePlayerId, symbol, direction: 'buy', quantity: 4, price: 50 });
    const [buy] = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol,
      direction: 'buy',
      quantity: 2,
      orderType: 'limit',
      timeInForce: 'gtc',
      limitPrice: 10,
    });
    const sell = await reservePendingTrade(db, {
      gamePlayerId,
      symbol,
      direction: 'sell',
      quantity: 3,
      reservedPrice: 50,
    });
    const cashBeforeOrders = START - 4 * 50;
    await endGame(gameId);

    provider.setQuote(symbol, { price: 5 });
    await runPendingOrdersTick({
      db,
      provider,
      marketStatusProvider: new MockMarketStatusProvider(),
      lifecycle: new GameLifecycle({ db, bus: new EventBus(), config: RuntimeConfig.fromEnvironment() }),
      config: RuntimeConfig.fromEnvironment(),
    });

    expect(await tradeOf(buy!.id)).toMatchObject({ status: 'cancelled', cancelReason: 'GAME_ENDED' });
    expect(await tradeOf(sell.id)).toMatchObject({ status: 'cancelled', cancelReason: 'GAME_ENDED' });
    expect(await cashOf(gamePlayerId)).toBe(cashBeforeOrders);
    expect(await holdingOf(gamePlayerId, symbol)).toMatchObject({ quantity: 4, reservedQuantity: 0 });
  });

  // The expiry sweep used to select pending rows but cancel through a path that
  // matched only working ones, skipping them silently. Latent while no pending
  // row carries expiresAt.
  it('an expired pending order is cancelled and refunded', async () => {
    const { gamePlayerId } = await newGame();
    const symbol = nextSymbol();
    const pending = await reservePendingTrade(db, {
      gamePlayerId,
      symbol,
      direction: 'buy',
      quantity: 2,
      reservedPrice: 100,
    });
    await db
      .update(schema.trades)
      .set({ expiresAt: '2000-01-01T00:00:00.000Z' })
      .where(eq(schema.trades.id, pending.id));

    const { cancelled, failures } = await expireDayOrders(db);
    const cancelledIds = cancelled.map((c) => c.tradeId);

    expect(failures).toEqual([]);
    expect(cancelledIds).toContain(pending.id);
    expect((await tradeOf(pending.id)).status).toBe('cancelled');
    expect(await cashOf(gamePlayerId)).toBe(START);
  });

  // Either player DELETE route cancels any open order of the caller's, so a
  // client using either gets the same result; each keeps its own responses.
  it('each player cancel route cancels an order of the other stage and releases what it holds', async () => {
    const { gameId, gamePlayerId } = await newGame();
    const symbol = nextSymbol();
    const pending = await reservePendingTrade(db, {
      gamePlayerId,
      symbol,
      direction: 'buy',
      quantity: 1,
      reservedPrice: 100,
    });
    const { entry, tp, sl } = await placeBracket(gamePlayerId, symbol);

    const viaWorking = await app.inject({
      method: 'DELETE',
      url: `/games/${gameId}/trades/${pending.id}`,
      headers: auth(),
    });
    expect(viaWorking.statusCode).toBe(204);

    const viaPending = await app.inject({
      method: 'DELETE',
      url: `/games/${gameId}/trades/pending/${entry.id}`,
      headers: auth(),
    });
    expect(viaPending.statusCode).toBe(204);

    expect(await tradeOf(pending.id)).toMatchObject({ status: 'cancelled', cancelReason: 'USER_CANCELLED' });
    expect(await tradeOf(entry.id)).toMatchObject({ status: 'cancelled', cancelReason: 'USER_CANCELLED' });
    expect(await tradeOf(tp.id)).toMatchObject({ status: 'cancelled', cancelReason: 'PARENT_CANCELLED' });
    expect(await tradeOf(sl.id)).toMatchObject({ status: 'cancelled', cancelReason: 'PARENT_CANCELLED' });
    expect(await cashOf(gamePlayerId)).toBe(START);

    // A second cancel of either is each route's own 404.
    const again = await app.inject({ method: 'DELETE', url: `/games/${gameId}/trades/${entry.id}`, headers: auth() });
    expect(again.statusCode).toBe(404);
    expect(again.json()).toEqual({ error: 'Working order not found' });
    const againPending = await app.inject({
      method: 'DELETE',
      url: `/games/${gameId}/trades/pending/${pending.id}`,
      headers: auth(),
    });
    expect(againPending.statusCode).toBe(404);
    expect(againPending.json()).toEqual({ error: 'Pending trade not found' });
  });
});
