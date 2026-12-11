import { describe, it, expect, beforeAll, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { createTestDb } from '../helpers/app.js';
import { schema } from '../../src/db/index.js';
import type { Db } from '../../src/db/index.js';
import { EventBus } from '../../src/events/bus.js';
import type { DomainEvent } from '../../src/events/types.js';
import { GameLifecycle, statusAt } from '../../src/services/game-lifecycle.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { placeWorkingOrder } from '../../src/services/working-order.js';
import { reservePendingTrade } from '../../src/services/pending-trade.js';

const NOW = '2026-06-01T00:00:00.000Z';

describe('GameLifecycle status transitions', () => {
  let db: Db;
  let userId: string;

  beforeAll(async () => {
    db = (await createTestDb()) as unknown as Db;
    const [user] = await db
      .insert(schema.users)
      .values({ username: 'lifecycle-owner', passwordHash: 'x' })
      .returning({ id: schema.users.id });
    if (!user) throw new Error('Failed to insert test user');
    userId = user.id;
  });

  /** A lifecycle on a real bus that records every event it carries. */
  function lifecycleWithLog() {
    const bus = new EventBus();
    const events: DomainEvent[] = [];
    for (const type of ['game.started', 'game.ended', 'snapshot.recorded'] as const) {
      bus.on(type, (e) => {
        events.push(e);
      });
    }
    return { lifecycle: new GameLifecycle({ db, bus, config: RuntimeConfig.fromEnvironment() }), events };
  }

  async function insertGame(startDate: string, endDate: string, status: 'pending' | 'active' | 'ended' = 'pending') {
    const [g] = await db
      .insert(schema.games)
      .values({ name: 'Test', startDate, endDate, startingBalance: 10000, status, createdBy: userId })
      .returning();
    if (!g) throw new Error('Failed to insert test game');
    await db.insert(schema.gamePlayers).values({ gameId: g.id, userId, cashBalance: 10000 });
    return g;
  }

  async function storedStatus(gameId: string) {
    const [row] = await db.select({ status: schema.games.status }).from(schema.games).where(eq(schema.games.id, gameId));
    return row?.status;
  }

  const ofType = (events: DomainEvent[], type: DomainEvent['type'], gameId: string) =>
    events.filter((e) => e.type === type && 'gameId' in e && e.gameId === gameId);

  it('pending → active writes the status and emits game.started once', async () => {
    const { lifecycle, events } = lifecycleWithLog();
    const g = await insertGame('2026-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z');
    expect(await lifecycle.recomputeStatus(g, NOW)).toBe('active');
    expect(await storedStatus(g.id)).toBe('active');
    expect(ofType(events, 'game.started', g.id)).toHaveLength(1);
  });

  it('active → ended takes the final snapshot and emits game.ended with the ranking', async () => {
    const { lifecycle, events } = lifecycleWithLog();
    const g = await insertGame('2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'active');
    expect(await lifecycle.recomputeStatus(g, NOW)).toBe('ended');
    expect(await storedStatus(g.id)).toBe('ended');
    const ended = ofType(events, 'game.ended', g.id);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ type: 'game.ended', finalRanking: [{ rank: 1 }] });
    const snapshots = await db.select().from(schema.portfolioSnapshots).where(eq(schema.portfolioSnapshots.gameId, g.id));
    expect(snapshots).toHaveLength(1);
  });

  it('an ended game stays ended and emits nothing', async () => {
    const { lifecycle, events } = lifecycleWithLog();
    const g = await insertGame('2026-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', 'ended');
    expect(await lifecycle.recomputeStatus(g, NOW)).toBe('ended');
    expect(events).toHaveLength(0);
  });

  it('a game whose start is in the future stays pending and emits nothing', async () => {
    const { lifecycle, events } = lifecycleWithLog();
    const g = await insertGame('2099-01-01T00:00:00.000Z', '2099-06-01T00:00:00.000Z');
    expect(await lifecycle.recomputeStatus(g, NOW)).toBe('pending');
    expect(events).toHaveLength(0);
  });

  // Pinned: a game nobody observed while it ran goes straight to ended, and
  // no game.started is ever sent for it. Nothing listens to game.started today.
  it('pending → ended in one observation emits game.ended only', async () => {
    const { lifecycle, events } = lifecycleWithLog();
    const g = await insertGame('2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
    expect(await lifecycle.recomputeStatus(g, NOW)).toBe('ended');
    expect(ofType(events, 'game.started', g.id)).toHaveLength(0);
    expect(ofType(events, 'game.ended', g.id)).toHaveLength(1);
  });

  it('concurrent observers of one transition run its effects once', async () => {
    const { lifecycle, events } = lifecycleWithLog();
    const g = await insertGame('2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'active');
    const statuses = await Promise.all([
      lifecycle.recomputeStatus(g, NOW),
      lifecycle.recomputeStatus(g, NOW),
      lifecycle.recomputeStatus(g, NOW),
    ]);
    expect(statuses).toEqual(['ended', 'ended', 'ended']);
    expect(ofType(events, 'game.ended', g.id)).toHaveLength(1);
    const snapshots = await db.select().from(schema.portfolioSnapshots).where(eq(schema.portfolioSnapshots.gameId, g.id));
    expect(snapshots).toHaveLength(1);
  });

  it('a stale record that another observer already moved is re-read, not re-run', async () => {
    const { lifecycle, events } = lifecycleWithLog();
    const g = await insertGame('2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'active');
    await lifecycle.recomputeStatus(g, NOW);
    // The caller's copy still says active; the row says ended.
    expect(await lifecycle.recomputeStatus(g, NOW)).toBe('ended');
    expect(ofType(events, 'game.ended', g.id)).toHaveLength(1);
  });

  it('a stale record behind the row is caught up to the transition it still owes', async () => {
    const { lifecycle, events } = lifecycleWithLog();
    // Stored pending; the caller believes active. The guard on `active` loses,
    // the row is re-read, and pending → ended is the transition that runs.
    const g = await insertGame('2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'pending');
    expect(await lifecycle.recomputeStatus({ ...g, status: 'active' }, NOW)).toBe('ended');
    expect(await storedStatus(g.id)).toBe('ended');
    expect(ofType(events, 'game.ended', g.id)).toHaveLength(1);
  });

  it('sweepStatuses moves every game behind the clock, with effects, and leaves the rest', async () => {
    const { lifecycle, events } = lifecycleWithLog();
    const toStart = await insertGame('2026-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', 'pending');
    const toEnd = await insertGame('2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', 'active');
    const skipped = await insertGame('2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', 'pending');
    const upcoming = await insertGame('2099-01-01T00:00:00.000Z', '2099-06-01T00:00:00.000Z', 'pending');
    const running = await insertGame('2026-01-01T00:00:00.000Z', '2099-06-01T00:00:00.000Z', 'active');

    expect(await lifecycle.sweepStatuses(NOW)).toBeGreaterThanOrEqual(3);
    expect(await storedStatus(toStart.id)).toBe('active');
    expect(await storedStatus(toEnd.id)).toBe('ended');
    expect(await storedStatus(skipped.id)).toBe('ended');
    expect(await storedStatus(upcoming.id)).toBe('pending');
    expect(await storedStatus(running.id)).toBe('active');
    expect(ofType(events, 'game.started', toStart.id)).toHaveLength(1);
    expect(ofType(events, 'game.ended', toEnd.id)).toHaveLength(1);
    expect(ofType(events, 'game.ended', skipped.id)).toHaveLength(1);

    // A second sweep finds nothing left to do.
    expect(await lifecycle.sweepStatuses(NOW)).toBe(0);
  });

  it('a game whose transition throws is logged and does not stop the sweep', async () => {
    const bus = new EventBus();
    const ended: string[] = [];
    bus.on('game.ended', (e) => {
      ended.push(e.gameId);
    });
    const error = vi.fn();
    const logger = { error } as unknown as FastifyBaseLogger;
    const lifecycle = new GameLifecycle({ db, bus, config: RuntimeConfig.fromEnvironment(), logger });
    const broken = await insertGame('2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', 'active');
    const healthy = await insertGame('2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', 'active');
    const real = lifecycle.recomputeStatus.bind(lifecycle);
    vi.spyOn(lifecycle, 'recomputeStatus').mockImplementation(async (game, now) => {
      if (game.id === broken.id) throw new Error('boom');
      return real(game, now);
    });

    await lifecycle.sweepStatuses(NOW);

    expect(await storedStatus(healthy.id)).toBe('ended');
    expect(ended).toContain(healthy.id);
    expect(await storedStatus(broken.id)).toBe('active');
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ gameId: broken.id }), expect.any(String));
  });

  it('a sweep racing a request runs the end once', async () => {
    const { lifecycle, events } = lifecycleWithLog();
    const g = await insertGame('2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', 'active');
    await Promise.all([lifecycle.sweepStatuses(NOW), lifecycle.recomputeStatus(g, NOW)]);
    expect(ofType(events, 'game.ended', g.id)).toHaveLength(1);
  });

  /** A buy that holds cash and a sell that holds shares, in `g`'s only seat. */
  async function openOrdersIn(gameId: string, symbol: string) {
    const [seat] = await db
      .select({ id: schema.gamePlayers.id })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, gameId));
    const gamePlayerId = seat!.id;
    await db.insert(schema.portfolios).values({ gamePlayerId, symbol, quantity: 10, avgCostBasis: 50 });
    const [buy] = await placeWorkingOrder(db, {
      gamePlayerId,
      symbol,
      direction: 'buy',
      quantity: 2,
      orderType: 'limit',
      timeInForce: 'gtc',
      limitPrice: 40,
    });
    const sell = await reservePendingTrade(db, { gamePlayerId, symbol, direction: 'sell', quantity: 3, reservedPrice: 50 });
    return { gamePlayerId, buyId: buy!.id, sellId: sell.id };
  }

  const tradeRow = async (id: string) =>
    (await db.select().from(schema.trades).where(eq(schema.trades.id, id)))[0]!;

  it('ending a game cancels its open orders and gives back what they held', async () => {
    const { lifecycle, events } = lifecycleWithLog();
    const g = await insertGame('2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', 'active');
    const { gamePlayerId, buyId, sellId } = await openOrdersIn(g.id, 'ENDO');

    await lifecycle.sweepStatuses(NOW);

    expect(await tradeRow(buyId)).toMatchObject({ status: 'cancelled', cancelReason: 'GAME_ENDED' });
    expect(await tradeRow(sellId)).toMatchObject({ status: 'cancelled', cancelReason: 'GAME_ENDED' });
    const [seat] = await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.id, gamePlayerId));
    expect(Number(seat!.cashBalance)).toBe(10000);
    const [holding] = await db.select().from(schema.portfolios).where(eq(schema.portfolios.gamePlayerId, gamePlayerId));
    expect(holding).toMatchObject({ quantity: 10, reservedQuantity: 0 });
    expect(ofType(events, 'game.ended', g.id)[0]).toMatchObject({ finalRanking: [{ rank: 1, totalValue: 10500 }] });
  });

  it('an order that cannot be cancelled at the end is logged; the ranking and game.ended still go out', async () => {
    const bus = new EventBus();
    const ended: DomainEvent[] = [];
    bus.on('game.ended', (e) => {
      ended.push(e);
    });
    const error = vi.fn();
    const logger = { error } as unknown as FastifyBaseLogger;
    const lifecycle = new GameLifecycle({ db, bus, config: RuntimeConfig.fromEnvironment(), logger });
    const g = await insertGame('2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', 'active');
    const { gamePlayerId, sellId } = await openOrdersIn(g.id, 'ENDB');
    // A holding that no longer reserves the sell's shares: the cancel refuses it.
    await db.update(schema.portfolios).set({ reservedQuantity: 0 }).where(eq(schema.portfolios.gamePlayerId, gamePlayerId));

    await lifecycle.sweepStatuses(NOW);

    expect((await tradeRow(sellId)).status).toBe('pending');
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ gameId: g.id }), expect.stringContaining('open orders'));
    expect(ended.filter((e) => e.type === 'game.ended' && e.gameId === g.id)).toEqual([
      expect.objectContaining({ finalRanking: [expect.objectContaining({ rank: 1 })] }),
    ]);
  });

  it('recomputeStatuses returns statuses for all games', async () => {
    const { lifecycle } = lifecycleWithLog();
    const g1 = await insertGame('2026-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z');
    const g2 = await insertGame('2099-01-01T00:00:00.000Z', '2099-06-01T00:00:00.000Z');
    const map = await lifecycle.recomputeStatuses([g1, g2], NOW);
    expect(map.get(g1.id)).toBe('active');
    expect(map.get(g2.id)).toBe('pending');
  });
});

// Postgres stores the game dates as `timestamp` (no zone) and postgres-js hands
// them back as raw text, so statusAt sees whatever form the driver produced.
describe('statusAt compares instants, whatever textual form a driver returns', () => {
  const game = (startDate: string, endDate: string) => ({ id: 'g', startDate, endDate, status: 'pending' as const });
  // Noon UTC on the end date: still running until 18:00.
  const noon = '2026-06-01T12:00:00.000Z';

  it.each([
    ['ISO with milliseconds', '2026-05-01T00:00:00.000Z', '2026-06-01T18:00:00.000Z'],
    ['ISO without milliseconds', '2026-05-01T00:00:00Z', '2026-06-01T18:00:00Z'],
    ['postgres timestamp, no zone', '2026-05-01 00:00:00', '2026-06-01 18:00:00'],
    ['postgres timestamp with fractional seconds', '2026-05-01 00:00:00.123456', '2026-06-01 18:00:00.5'],
    ['postgres timestamptz', '2026-05-01 00:00:00+00', '2026-06-01 18:00:00+00'],
  ])('%s: active before the end instant on the end date', (_form, start, end) => {
    expect(statusAt(game(start, end), noon)).toBe('active');
  });

  it.each([
    ['ISO', '2026-06-01T12:00:00.000Z'],
    ['postgres timestamp, no zone', '2026-06-01 12:00:00'],
    ['postgres timestamptz', '2026-06-01 12:00:00+00'],
  ])('%s: ended exactly at the end instant', (_form, end) => {
    expect(statusAt(game('2026-05-01 00:00:00', end), noon)).toBe('ended');
  });

  it('pending before a start later on the same day, in the zone-less form', () => {
    expect(statusAt(game('2026-06-01 18:00:00', '2026-07-01 00:00:00'), noon)).toBe('pending');
  });

  it('honours an explicit offset', () => {
    // 13:00+02 is 11:00 UTC, before noon UTC.
    expect(statusAt(game('2026-05-01 00:00:00', '2026-06-01 13:00:00+02'), noon)).toBe('ended');
  });

  it('throws on a date it cannot read rather than guessing a status', () => {
    expect(() => statusAt(game('2026-05-01 00:00:00', 'not a date'), noon)).toThrow(/endDate/);
  });
});
