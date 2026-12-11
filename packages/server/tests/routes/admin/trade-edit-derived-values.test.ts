import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../../../src/db/index.js';
import { schema } from '../../../src/db/index.js';
import { createTestAppWithDb, registerAdmin } from '../../helpers/app.js';
import { MockStockProvider } from '../../helpers/mock-provider.js';
import { executeTrade } from '../../../src/services/trade.js';
import { expectCashInvariant, expectReservationInvariant } from '../../helpers/invariants.js';

const START = 10_000;
const SYMBOL = 'DRVD';

/**
 * What an admin price edit or reversal does to the values derived from a
 * trade: the holding's average cost basis, and the player's statistics.
 */
describe('admin trade edits and derived values', () => {
  let app: FastifyInstance;
  let db: Db;
  let adminToken: string;
  const players: string[] = [];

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
    await expectCashInvariant(db, players);
  });

  const auth = () => ({ Authorization: `Bearer ${adminToken}` });

  async function newPlayer(): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/games',
      headers: auth(),
      payload: {
        name: `derived-${Math.random().toString(36).slice(2)}`,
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
    return player!.id;
  }

  // Distinct fill times: two fills in one millisecond have no order a replay can recover.
  let clock = Date.parse('2026-01-05T15:00:00.000Z');
  const trade = async (gamePlayerId: string, direction: 'buy' | 'sell', quantity: number, price: number) => {
    const executedAt = new Date((clock += 1000)).toISOString();
    return (await executeTrade(db, { gamePlayerId, symbol: SYMBOL, direction, quantity, price, executedAt })).trade;
  };

  const editPrice = (tradeId: string, price: number) =>
    app.inject({ method: 'PATCH', url: `/admin/trades/${tradeId}/price`, headers: auth(), payload: { price } });

  const reverse = (tradeId: string) =>
    app.inject({ method: 'POST', url: `/admin/trades/${tradeId}/reverse`, headers: auth() });

  async function holding(gamePlayerId: string) {
    const [row] = await db
      .select({ quantity: schema.portfolios.quantity, avgCostBasis: schema.portfolios.avgCostBasis })
      .from(schema.portfolios)
      .where(and(eq(schema.portfolios.gamePlayerId, gamePlayerId), eq(schema.portfolios.symbol, SYMBOL)))
      .limit(1);
    return row ? { quantity: row.quantity, avgCostBasis: Number(row.avgCostBasis) } : undefined;
  }

  async function cashOf(gamePlayerId: string): Promise<number> {
    const [row] = await db
      .select({ cash: schema.gamePlayers.cashBalance })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.id, gamePlayerId));
    return Number(row?.cash);
  }

  async function statsOf(gamePlayerId: string) {
    const [row] = await db
      .select()
      .from(schema.gamePlayerStats)
      .where(eq(schema.gamePlayerStats.gamePlayerId, gamePlayerId));
    return row;
  }

  describe('average cost basis after a buy price edit', () => {
    it('follows the edited price of a single lot', async () => {
      const gamePlayerId = await newPlayer();
      const bought = await trade(gamePlayerId, 'buy', 10, 100);

      expect((await editPrice(bought.id, 90)).statusCode).toBe(204);

      expect(await holding(gamePlayerId)).toEqual({ quantity: 10, avgCostBasis: 90 });
    });

    it('re-weighs a multi-lot position', async () => {
      const gamePlayerId = await newPlayer();
      await trade(gamePlayerId, 'buy', 10, 100);
      const second = await trade(gamePlayerId, 'buy', 10, 200);
      expect(await holding(gamePlayerId)).toEqual({ quantity: 20, avgCostBasis: 150 });

      expect((await editPrice(second.id, 160)).statusCode).toBe(204);

      expect(await holding(gamePlayerId)).toEqual({ quantity: 20, avgCostBasis: 130 });
    });

    it('carries the edit through a partial sell and a later buy', async () => {
      const gamePlayerId = await newPlayer();
      const first = await trade(gamePlayerId, 'buy', 10, 100);
      await trade(gamePlayerId, 'sell', 5, 120);
      await trade(gamePlayerId, 'buy', 5, 200);
      expect(await holding(gamePlayerId)).toEqual({ quantity: 10, avgCostBasis: 150 });

      expect((await editPrice(first.id, 80)).statusCode).toBe(204);

      // 5 left at 80, then 5 bought at 200.
      expect(await holding(gamePlayerId)).toEqual({ quantity: 10, avgCostBasis: 140 });
    });

    it('leaves no holding behind for a position the history has closed', async () => {
      const gamePlayerId = await newPlayer();
      const bought = await trade(gamePlayerId, 'buy', 10, 100);
      await trade(gamePlayerId, 'sell', 10, 120);

      expect((await editPrice(bought.id, 90)).statusCode).toBe(204);

      expect(await holding(gamePlayerId)).toBeUndefined();
      expect(await cashOf(gamePlayerId)).toBe(START - 900 + 1200);
    });

    it('refuses, and changes nothing, when the holding is not what its trades replay to', async () => {
      const gamePlayerId = await newPlayer();
      const bought = await trade(gamePlayerId, 'buy', 10, 100);
      // An admin share grant: five shares no trade row explains.
      const grant = await app.inject({
        method: 'POST',
        url: `/admin/players/${gamePlayerId}/holdings`,
        headers: auth(),
        payload: { symbol: SYMBOL, quantityDelta: 5, costBasis: 40 },
      });
      expect(grant.statusCode, grant.body).toBe(204);
      const before = await holding(gamePlayerId);

      const res = await editPrice(bought.id, 90);

      expect(res.statusCode).toBe(409);
      expect(res.json<{ error: string }>().error).toBe('holding_history_mismatch');
      expect(await holding(gamePlayerId)).toEqual(before);
      expect(await cashOf(gamePlayerId)).toBe(START - 1000);
      const [row] = await db.select({ price: schema.trades.price }).from(schema.trades).where(eq(schema.trades.id, bought.id));
      expect(Number(row?.price)).toBe(100);
    });

    it('leaves the average alone for a sell price edit', async () => {
      const gamePlayerId = await newPlayer();
      await trade(gamePlayerId, 'buy', 10, 100);
      const sold = await trade(gamePlayerId, 'sell', 4, 120);

      expect((await editPrice(sold.id, 130)).statusCode).toBe(204);

      expect(await holding(gamePlayerId)).toEqual({ quantity: 6, avgCostBasis: 100 });
    });
  });
  describe('average cost basis after a reversal', () => {
    // TODO(admin-trade-edit-derived-values): a reversal moves cash and shares but
    // does not re-derive the average; see docs/design.md → Known Gaps.
    it.skip('a reversed buy no longer weighs in the average', async () => {
      const gamePlayerId = await newPlayer();
      await trade(gamePlayerId, 'buy', 10, 100);
      const second = await trade(gamePlayerId, 'buy', 10, 200);

      expect((await reverse(second.id)).statusCode).toBe(204);

      // Today: { quantity: 10, avgCostBasis: 150 }.
      expect(await holding(gamePlayerId)).toEqual({ quantity: 10, avgCostBasis: 100 });
    });

    // TODO(admin-trade-edit-derived-values): as above.
    it.skip('a reversed closing sell reopens the position at what the shares cost', async () => {
      const gamePlayerId = await newPlayer();
      await trade(gamePlayerId, 'buy', 10, 100);
      const sold = await trade(gamePlayerId, 'sell', 10, 150);

      expect((await reverse(sold.id)).statusCode).toBe(204);

      // Today: { quantity: 10, avgCostBasis: 150 }, the sale price.
      expect(await holding(gamePlayerId)).toEqual({ quantity: 10, avgCostBasis: 100 });
    });
  });

  describe('game_player_stats after a reversal or a price edit', () => {
    // TODO(admin-trade-edit-derived-values): the statistics are accumulated per
    // fill and never rebuilt; see docs/design.md → Known Gaps.
    it.skip('a reversed sell leaves the trade counts, volume and realized P&L', async () => {
      const gamePlayerId = await newPlayer();
      await trade(gamePlayerId, 'buy', 10, 90);
      const sold = await trade(gamePlayerId, 'sell', 10, 150);

      expect((await reverse(sold.id)).statusCode).toBe(204);

      // Today: totalTrades 2, sellTrades 1, totalVolumeTraded 2,400,
      // realizedPnl 600, winningClosedPositions 1, bestSinglePnl 600.
      expect(await statsOf(gamePlayerId)).toMatchObject({
        totalTrades: 1,
        sellTrades: 0,
        totalVolumeTraded: 900,
        realizedPnl: 0,
        winningClosedPositions: 0,
        bestSinglePnl: null,
      });
    });

    // TODO(admin-trade-edit-derived-values): as above.
    it.skip('a price edit leaves the realized P&L and volume of the old price', async () => {
      const gamePlayerId = await newPlayer();
      const bought = await trade(gamePlayerId, 'buy', 10, 90);
      const sold = await trade(gamePlayerId, 'sell', 10, 150);

      expect((await editPrice(sold.id, 130)).statusCode).toBe(204);
      expect((await editPrice(bought.id, 100)).statusCode).toBe(204);

      // Today: realizedPnl 600 and totalVolumeTraded 2,400 (the fills' prices).
      expect(await statsOf(gamePlayerId)).toMatchObject({
        totalVolumeTraded: 2300,
        realizedPnl: 300,
        bestSinglePnl: 300,
      });
    });
  });
});
