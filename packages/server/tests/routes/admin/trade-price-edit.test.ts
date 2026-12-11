import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../../../src/db/index.js';
import { schema } from '../../../src/db/index.js';
import { createTestAppWithDb, registerAdmin } from '../../helpers/app.js';
import { MockStockProvider } from '../../helpers/mock-provider.js';
import { executeTrade } from '../../../src/services/trade.js';
import { expectCashInvariant } from '../../helpers/invariants.js';

const START = 10_000;

/**
 * `PATCH /admin/trades/:id/price` rewrites an executed trade's fill price and
 * moves the player's cash by the difference; holdings are left as they are.
 */
describe('PATCH /admin/trades/:id/price', () => {
  let app: FastifyInstance;
  let db: Db;
  let adminToken: string;

  beforeAll(async () => {
    const built = await createTestAppWithDb(new MockStockProvider());
    app = built.app;
    db = built.db as unknown as Db;
    adminToken = (await registerAdmin(app, `admin-${Math.random().toString(36).slice(2)}`)).token;
  });

  afterAll(async () => {
    await app.close();
  });

  const players: string[] = [];
  /** Players whose balance a test wrote directly, so no trade explains it. */
  const balanceSetByHand: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await expectCashInvariant(db, players, { balanceSetByHand });
  });

  const auth = () => ({ Authorization: `Bearer ${adminToken}` });

  async function newPlayer(): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/games',
      headers: auth(),
      payload: {
        name: `price-edit-${Math.random().toString(36).slice(2)}`,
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

  const trade = (gamePlayerId: string, direction: 'buy' | 'sell', quantity: number, price: number) =>
    executeTrade(db, { gamePlayerId, symbol: 'EDIT', direction, quantity, price });

  const editPrice = (tradeId: string, price: number) =>
    app.inject({ method: 'PATCH', url: `/admin/trades/${tradeId}/price`, headers: auth(), payload: { price } });

  async function cashOf(gamePlayerId: string): Promise<number> {
    const [row] = await db
      .select({ cash: schema.gamePlayers.cashBalance })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.id, gamePlayerId));
    return Number(row?.cash);
  }

  async function tradeRow(tradeId: string) {
    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, tradeId));
    return row!;
  }

  /** Lets a competing writer commit between the route's reads and its transaction. */
  function commitBeforeNextTransaction(hook: () => Promise<void>): void {
    const original = db.transaction.bind(db) as Db['transaction'];
    vi.spyOn(db, 'transaction').mockImplementationOnce((async (...args: Parameters<Db['transaction']>) => {
      await hook();
      return original(...args);
    }) as Db['transaction']);
  }

  it('lowering a buy price refunds the difference', async () => {
    const gamePlayerId = await newPlayer();
    const { trade: bought } = await trade(gamePlayerId, 'buy', 10, 100);

    const res = await editPrice(bought.id, 90);

    expect(res.statusCode, res.body).toBe(204);
    expect(await cashOf(gamePlayerId)).toBe(START - 900);
    expect(Number((await tradeRow(bought.id)).price)).toBe(90);
  });

  it('raising a sell price credits the difference, and the audit row records it', async () => {
    const gamePlayerId = await newPlayer();
    await trade(gamePlayerId, 'buy', 10, 100);
    const { trade: sold } = await trade(gamePlayerId, 'sell', 10, 110);

    const res = await editPrice(sold.id, 130);

    expect(res.statusCode, res.body).toBe(204);
    expect(await cashOf(gamePlayerId)).toBe(START - 1000 + 1300);
    const [entry] = await db
      .select()
      .from(schema.adminAuditLog)
      .where(and(eq(schema.adminAuditLog.targetId, sold.id), eq(schema.adminAuditLog.action, 'trade.edit_price')));
    expect(JSON.parse(entry!.before!)).toEqual({ price: 110 });
    expect(JSON.parse(entry!.after!)).toEqual({ price: 130 });
    expect(JSON.parse(entry!.metadata!)).toEqual({ cashDelta: 200 });
  });

  it('refuses an edit that would push cash negative, and changes nothing', async () => {
    const gamePlayerId = await newPlayer();
    const { trade: bought } = await trade(gamePlayerId, 'buy', 100, 100);

    const res = await editPrice(bought.id, 101);

    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: string }>().error).toBe('would_violate_invariants');
    expect(await cashOf(gamePlayerId)).toBe(0);
    expect(Number((await tradeRow(bought.id)).price)).toBe(100);
  });

  // Regression: the balance used to be read outside the transaction and written back absolute.
  it('keeps a cash change that commits between its read and its write', async () => {
    const gamePlayerId = await newPlayer();
    const { trade: bought } = await trade(gamePlayerId, 'buy', 10, 100);
    commitBeforeNextTransaction(async () => {
      // Another of the player's trades settles in the window and credits 500.
      await db
        .update(schema.gamePlayers)
        .set({ cashBalance: sql`${schema.gamePlayers.cashBalance} + 500` })
        .where(eq(schema.gamePlayers.id, gamePlayerId));
      balanceSetByHand.push(gamePlayerId);
    });

    const res = await editPrice(bought.id, 90);

    expect(res.statusCode, res.body).toBe(204);
    expect(await cashOf(gamePlayerId)).toBe(START - 1000 + 500 + 100);
  });

  // Regression: the price write used to be unguarded, so it overwrote a reversal's refund.
  it('does not move cash for a trade reversed between its read and its write', async () => {
    const gamePlayerId = await newPlayer();
    const { trade: bought } = await trade(gamePlayerId, 'buy', 10, 100);
    commitBeforeNextTransaction(async () => {
      const res = await app.inject({ method: 'POST', url: `/admin/trades/${bought.id}/reverse`, headers: auth() });
      expect(res.statusCode, res.body).toBe(204);
    });

    const res = await editPrice(bought.id, 90);

    expect(res.statusCode).toBe(409);
    expect(await cashOf(gamePlayerId)).toBe(START);
    expect(await tradeRow(bought.id)).toMatchObject({ status: 'cancelled', price: 100 });
  });

  // Regression: the reversal's flip was guarded on the status only, so it refunded a price an edit had replaced.
  it('a reversal does not refund a price that an edit replaced between its read and its write', async () => {
    const gamePlayerId = await newPlayer();
    const { trade: bought } = await trade(gamePlayerId, 'buy', 10, 100);
    commitBeforeNextTransaction(async () => {
      const res = await editPrice(bought.id, 80);
      expect(res.statusCode, res.body).toBe(204);
    });

    const res = await app.inject({ method: 'POST', url: `/admin/trades/${bought.id}/reverse`, headers: auth() });

    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: string; message: string }>()).toMatchObject({ error: 'race_lost', message: expect.stringMatching(/nothing was changed/) });
    expect(await tradeRow(bought.id)).toMatchObject({ status: 'executed', price: 80 });
    expect(await cashOf(gamePlayerId)).toBe(START - 800);
  });

  it('leaves cash consistent with the final price when another edit commits in between', async () => {
    const gamePlayerId = await newPlayer();
    const { trade: bought } = await trade(gamePlayerId, 'buy', 10, 100);
    commitBeforeNextTransaction(async () => {
      const res = await editPrice(bought.id, 80);
      expect(res.statusCode, res.body).toBe(204);
    });

    const res = await editPrice(bought.id, 90);

    // The delta was computed from a price that is no longer on the row.
    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: string; message: string }>()).toMatchObject({ error: 'race_lost', message: expect.stringMatching(/nothing was changed/) });
    const finalPrice = Number((await tradeRow(bought.id)).price);
    expect(finalPrice).toBe(80);
    expect(await cashOf(gamePlayerId)).toBe(START - 10 * finalPrice);
  });
});
