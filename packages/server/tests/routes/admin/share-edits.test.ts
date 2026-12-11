import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../../../src/db/index.js';
import { schema } from '../../../src/db/index.js';
import { createTestAppWithDb, registerAdmin } from '../../helpers/app.js';
import { MockStockProvider } from '../../helpers/mock-provider.js';
import { expectCashInvariant, expectReservationInvariant } from '../../helpers/invariants.js';
import { executeTrade } from '../../../src/services/trade.js';
import { placeWorkingOrder } from '../../../src/services/working-order.js';

const START = 10_000;

/**
 * Admin share edits — adjusting or wiping a player's holdings, reversing a
 * trade — must not take shares an open sell order holds. Before they went
 * through `services/holdings.ts` they wrote absolute quantities with no regard
 * for open orders, which left orders pointing at shares that no longer existed.
 */
describe('admin share edits', () => {
  let app: FastifyInstance;
  let db: Db;
  let adminToken: string;
  const players: string[] = [];
  /** Players whose balance a test wrote directly, so no trade explains it. */
  const balanceSetByHand: string[] = [];

  beforeAll(async () => {
    const built = await createTestAppWithDb(new MockStockProvider());
    app = built.app;
    db = built.db as unknown as Db;
    adminToken = (await registerAdmin(app, `admin-${Math.random().toString(36).slice(2)}`)).token;
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(async () => {
    await expectReservationInvariant(db, players);
    await expectCashInvariant(db, players, { balanceSetByHand });
  });

  const auth = () => ({ Authorization: `Bearer ${adminToken}` });

  async function newPlayer(): Promise<{ gameId: string; gamePlayerId: string }> {
    const res = await app.inject({
      method: 'POST',
      url: '/games',
      headers: auth(),
      payload: {
        name: `share-edits-${Math.random().toString(36).slice(2)}`,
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
    players.push(player!.id);
    return { gameId, gamePlayerId: player!.id };
  }

  const buy = (gamePlayerId: string, symbol: string, quantity: number, price: number) =>
    executeTrade(db, { gamePlayerId, symbol, direction: 'buy', quantity, price });

  const sell = (gamePlayerId: string, symbol: string, quantity: number, price: number) =>
    executeTrade(db, { gamePlayerId, symbol, direction: 'sell', quantity, price });

  /** A resting stop sell: holds `quantity` of the player's shares. */
  const holdInOrder = (gamePlayerId: string, symbol: string, quantity: number) =>
    placeWorkingOrder(db, {
      gamePlayerId,
      symbol,
      direction: 'sell',
      quantity,
      orderType: 'stop',
      timeInForce: 'gtc',
      stopPrice: 1,
    });

  async function holdingOf(gamePlayerId: string, symbol: string) {
    const [row] = await db
      .select()
      .from(schema.portfolios)
      .where(and(eq(schema.portfolios.gamePlayerId, gamePlayerId), eq(schema.portfolios.symbol, symbol)))
      .limit(1);
    return row;
  }

  const marksOf = (gamePlayerId: string) =>
    db.select().from(schema.positionHighWater).where(eq(schema.positionHighWater.gamePlayerId, gamePlayerId));

  async function cashOf(gamePlayerId: string): Promise<number> {
    const [row] = await db
      .select({ cash: schema.gamePlayers.cashBalance })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.id, gamePlayerId));
    return Number(row?.cash);
  }

  async function statusOf(tradeId: string) {
    const [row] = await db.select({ status: schema.trades.status }).from(schema.trades).where(eq(schema.trades.id, tradeId));
    return row?.status;
  }

  const adjust = (gamePlayerId: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: `/admin/players/${gamePlayerId}/holdings`, headers: auth(), payload });

  const wipe = (gamePlayerId: string) =>
    app.inject({ method: 'DELETE', url: `/admin/players/${gamePlayerId}/holdings`, headers: auth() });

  const reverse = (tradeId: string) =>
    app.inject({ method: 'POST', url: `/admin/trades/${tradeId}/reverse`, headers: auth() });

  describe('POST /admin/players/:playerId/holdings', () => {
    it('opens a holding with its cost, an open date and marks', async () => {
      const { gamePlayerId } = await newPlayer();

      const res = await adjust(gamePlayerId, { symbol: 'ADDN', quantityDelta: 5, costBasis: 20 });

      expect(res.statusCode, res.body).toBe(204);
      const row = await holdingOf(gamePlayerId, 'ADDN');
      expect(row).toMatchObject({ quantity: 5, reservedQuantity: 0, avgCostBasis: 20 });
      expect(row?.openedAt).toEqual(expect.any(String));
      const [marks] = await db
        .select()
        .from(schema.positionHighWater)
        .where(eq(schema.positionHighWater.gamePlayerId, gamePlayerId));
      expect(marks).toMatchObject({ symbol: 'ADDN', openedAt: row?.openedAt });
    });

    it('needs a cost basis to open a holding', async () => {
      const { gamePlayerId } = await newPlayer();
      const res = await adjust(gamePlayerId, { symbol: 'NOCB', quantityDelta: 5 });
      expect(res.statusCode).toBe(400);
      expect(await holdingOf(gamePlayerId, 'NOCB')).toBeUndefined();
    });

    it('averages added shares in when given a cost basis, and keeps the average when not', async () => {
      const { gamePlayerId } = await newPlayer();
      await buy(gamePlayerId, 'AVGS', 10, 90);

      expect((await adjust(gamePlayerId, { symbol: 'AVGS', quantityDelta: 5, costBasis: 120 })).statusCode).toBe(204);
      expect(await holdingOf(gamePlayerId, 'AVGS')).toMatchObject({ quantity: 15, avgCostBasis: 100 });

      expect((await adjust(gamePlayerId, { symbol: 'AVGS', quantityDelta: 5 })).statusCode).toBe(204);
      expect(await holdingOf(gamePlayerId, 'AVGS')).toMatchObject({ quantity: 20, avgCostBasis: 100 });
    });

    it('removes shares no order holds, and closes the holding at zero', async () => {
      const { gamePlayerId } = await newPlayer();
      await buy(gamePlayerId, 'REMV', 10, 90);

      expect((await adjust(gamePlayerId, { symbol: 'REMV', quantityDelta: -4 })).statusCode).toBe(204);
      expect(await holdingOf(gamePlayerId, 'REMV')).toMatchObject({ quantity: 6, avgCostBasis: 90 });

      expect((await adjust(gamePlayerId, { symbol: 'REMV', quantityDelta: -6 })).statusCode).toBe(204);
      expect(await holdingOf(gamePlayerId, 'REMV')).toBeUndefined();
      expect(await marksOf(gamePlayerId)).toEqual([]);
    });

    it('refuses to remove more shares than the player owns', async () => {
      const { gamePlayerId } = await newPlayer();
      await buy(gamePlayerId, 'OVER', 10, 90);
      const res = await adjust(gamePlayerId, { symbol: 'OVER', quantityDelta: -11 });
      expect(res.statusCode).toBe(409);
      expect(res.json<{ error: string }>().error).toBe('would_violate_invariants');
      expect(await holdingOf(gamePlayerId, 'OVER')).toMatchObject({ quantity: 10 });
    });

    it('refuses to remove shares an open sell order holds, up to exactly what is free', async () => {
      const { gamePlayerId } = await newPlayer();
      await buy(gamePlayerId, 'RSVD', 10, 90);
      await holdInOrder(gamePlayerId, 'RSVD', 7);

      const refused = await adjust(gamePlayerId, { symbol: 'RSVD', quantityDelta: -4 });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ error: 'shares_reserved', reservedQuantity: 7 });
      expect(await holdingOf(gamePlayerId, 'RSVD')).toMatchObject({ quantity: 10, reservedQuantity: 7 });

      const allowed = await adjust(gamePlayerId, { symbol: 'RSVD', quantityDelta: -3 });
      expect(allowed.statusCode, allowed.body).toBe(204);
      expect(await holdingOf(gamePlayerId, 'RSVD')).toMatchObject({ quantity: 7, reservedQuantity: 7 });
    });

    it('records what it changed in the audit log', async () => {
      const { gamePlayerId } = await newPlayer();
      await buy(gamePlayerId, 'AUDT', 10, 90);
      await adjust(gamePlayerId, { symbol: 'AUDT', quantityDelta: -4, reason: 'test' });

      const [entry] = await db
        .select()
        .from(schema.adminAuditLog)
        .where(and(eq(schema.adminAuditLog.targetId, gamePlayerId), eq(schema.adminAuditLog.action, 'portfolio.adjust_holdings')));
      expect(JSON.parse(entry!.before!)).toEqual({ quantity: 10, avgCostBasis: 90 });
      expect(JSON.parse(entry!.after!)).toEqual({ symbol: 'AUDT', quantity: 6 });
    });
  });

  describe('DELETE /admin/players/:playerId/holdings', () => {
    it('wipes every holding when no order holds any shares', async () => {
      const { gamePlayerId } = await newPlayer();
      await buy(gamePlayerId, 'WIPA', 10, 9);
      await buy(gamePlayerId, 'WIPB', 5, 9);

      const res = await wipe(gamePlayerId);

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ holdingsWiped: 2 });
      expect(await holdingOf(gamePlayerId, 'WIPA')).toBeUndefined();
      expect(await holdingOf(gamePlayerId, 'WIPB')).toBeUndefined();
      expect(await marksOf(gamePlayerId)).toEqual([]);
    });

    it('wipes nothing while an open sell order holds shares, and names the holding', async () => {
      const { gamePlayerId } = await newPlayer();
      await buy(gamePlayerId, 'WIPC', 10, 9);
      await buy(gamePlayerId, 'WIPD', 5, 9);
      await holdInOrder(gamePlayerId, 'WIPD', 2);

      const res = await wipe(gamePlayerId);

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        error: 'shares_reserved',
        reserved: [{ symbol: 'WIPD', reservedQuantity: 2 }],
      });
      // All or nothing: the holding no order touches is still there too.
      expect(await holdingOf(gamePlayerId, 'WIPC')).toMatchObject({ quantity: 10 });
      expect(await holdingOf(gamePlayerId, 'WIPD')).toMatchObject({ quantity: 5, reservedQuantity: 2 });
      expect((await marksOf(gamePlayerId)).map((m) => m.symbol).sort()).toEqual(['WIPC', 'WIPD']);
    });
  });

  describe('POST /admin/trades/:id/reverse', () => {
    it('undoes a buy: cash back, shares out, trade cancelled', async () => {
      const { gamePlayerId } = await newPlayer();
      await buy(gamePlayerId, 'RVBY', 10, 90);
      const { trade } = await buy(gamePlayerId, 'RVBY', 5, 120);

      const res = await reverse(trade.id);

      expect(res.statusCode, res.body).toBe(204);
      expect(await cashOf(gamePlayerId)).toBe(START - 900);
      expect(await holdingOf(gamePlayerId, 'RVBY')).toMatchObject({ quantity: 10, reservedQuantity: 0 });
      expect(await statusOf(trade.id)).toBe('cancelled');
    });

    it('undoes the buy that opened a position: holding and marks both go', async () => {
      const { gamePlayerId } = await newPlayer();
      const { trade } = await buy(gamePlayerId, 'RVOP', 10, 90);
      expect(await marksOf(gamePlayerId)).toHaveLength(1);

      const res = await reverse(trade.id);

      expect(res.statusCode, res.body).toBe(204);
      expect(await cashOf(gamePlayerId)).toBe(START);
      expect(await holdingOf(gamePlayerId, 'RVOP')).toBeUndefined();
      expect(await marksOf(gamePlayerId)).toEqual([]);
    });

    it('refuses to undo a buy whose shares an open sell order holds', async () => {
      const { gamePlayerId } = await newPlayer();
      const { trade } = await buy(gamePlayerId, 'RVRS', 10, 90);
      await holdInOrder(gamePlayerId, 'RVRS', 10);

      const res = await reverse(trade.id);

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: 'shares_reserved', reservedQuantity: 10 });
      expect(await cashOf(gamePlayerId)).toBe(START - 900);
      expect(await holdingOf(gamePlayerId, 'RVRS')).toMatchObject({ quantity: 10, reservedQuantity: 10 });
      expect(await statusOf(trade.id)).toBe('executed');
    });

    it('undoes a partial sell: cash charged, shares back at the holding\'s own average', async () => {
      const { gamePlayerId } = await newPlayer();
      await buy(gamePlayerId, 'RVSL', 10, 90);
      const { trade } = await sell(gamePlayerId, 'RVSL', 4, 150);

      const res = await reverse(trade.id);

      expect(res.statusCode, res.body).toBe(204);
      expect(await cashOf(gamePlayerId)).toBe(START - 900);
      expect(await holdingOf(gamePlayerId, 'RVSL')).toMatchObject({ quantity: 10, avgCostBasis: 90 });
      expect(await statusOf(trade.id)).toBe('cancelled');
    });

    it('undoes a sell that closed the position by re-opening it', async () => {
      const { gamePlayerId } = await newPlayer();
      await buy(gamePlayerId, 'RVCL', 10, 90);
      const { trade } = await sell(gamePlayerId, 'RVCL', 10, 150);
      expect(await holdingOf(gamePlayerId, 'RVCL')).toBeUndefined();

      const res = await reverse(trade.id);

      expect(res.statusCode, res.body).toBe(204);
      expect(await cashOf(gamePlayerId)).toBe(START - 900);
      const row = await holdingOf(gamePlayerId, 'RVCL');
      expect(row).toMatchObject({ quantity: 10, reservedQuantity: 0, avgCostBasis: 150 });
      expect(row?.openedAt).toEqual(expect.any(String));
    });

    it('refuses to undo a sell the player can no longer pay back', async () => {
      const { gamePlayerId } = await newPlayer();
      await buy(gamePlayerId, 'RVPB', 10, 90);
      const { trade } = await sell(gamePlayerId, 'RVPB', 10, 150);
      await db.update(schema.gamePlayers).set({ cashBalance: 100 }).where(eq(schema.gamePlayers.id, gamePlayerId));
      balanceSetByHand.push(gamePlayerId);

      const res = await reverse(trade.id);

      expect(res.statusCode).toBe(409);
      expect(res.json<{ error: string }>().error).toBe('would_violate_invariants');
      expect(await cashOf(gamePlayerId)).toBe(100);
      expect(await holdingOf(gamePlayerId, 'RVPB')).toBeUndefined();
      expect(await statusOf(trade.id)).toBe('executed');
    });

    it('cannot be applied twice', async () => {
      const { gamePlayerId } = await newPlayer();
      await buy(gamePlayerId, 'RVTW', 10, 90);
      const { trade } = await buy(gamePlayerId, 'RVTW', 5, 90);

      expect((await reverse(trade.id)).statusCode).toBe(204);
      expect((await reverse(trade.id)).statusCode).toBe(409);
      expect(await holdingOf(gamePlayerId, 'RVTW')).toMatchObject({ quantity: 10 });
      expect(await cashOf(gamePlayerId)).toBe(START - 900);
    });
  });

  describe('POST /admin/trades/:id/reverse — game_player_stats', () => {
    // Current behaviour, recorded rather than endorsed: a reversal undoes cash
    // and shares but leaves the trade in the player's stats (an open question
    // for the owner; several of those columns are extremes and streaks that a
    // decrement cannot undo).
    it('leaves the reversed sell in the trade counts and the realized P&L', async () => {
      const { gamePlayerId } = await newPlayer();
      await buy(gamePlayerId, 'RVST', 10, 90);
      const { trade } = await sell(gamePlayerId, 'RVST', 10, 150);
      const statsOf = async () => {
        const [row] = await db
          .select()
          .from(schema.gamePlayerStats)
          .where(eq(schema.gamePlayerStats.gamePlayerId, gamePlayerId));
        return row;
      };
      const before = await statsOf();
      expect(before).toMatchObject({ totalTrades: 2, sellTrades: 1, realizedPnl: 600, winningClosedPositions: 1 });

      expect((await reverse(trade.id)).statusCode).toBe(204);

      expect(await statsOf()).toMatchObject({
        totalTrades: 2,
        sellTrades: 1,
        realizedPnl: 600,
        winningClosedPositions: 1,
        totalVolumeTraded: before!.totalVolumeTraded,
      });
    });
  });

  describe('POST /admin/games/:id/reset', () => {
    it('removes holdings together with the orders that held their shares', async () => {
      const { gameId, gamePlayerId } = await newPlayer();
      await buy(gamePlayerId, 'RSTA', 10, 90);
      await holdInOrder(gamePlayerId, 'RSTA', 10);

      const res = await app.inject({ method: 'POST', url: `/admin/games/${gameId}/reset?force=true`, headers: auth() });

      expect(res.statusCode, res.body).toBe(204);
      expect(await holdingOf(gamePlayerId, 'RSTA')).toBeUndefined();
      expect(await marksOf(gamePlayerId)).toEqual([]);
      expect(await db.select().from(schema.trades).where(eq(schema.trades.gamePlayerId, gamePlayerId))).toEqual([]);
      expect(await cashOf(gamePlayerId)).toBe(START);
    });
  });
});
