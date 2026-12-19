import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestDb } from '../helpers/app.js';
import { recordSnapshot, recordSnapshotsForActiveGames } from '../../src/services/portfolio-snapshot.js';
import { schema } from '../../src/db/index.js';
import type { Db } from '../../src/db/index.js';
import { EventBus } from '../../src/events/bus.js';

describe('recordSnapshot', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  let gameId: string;

  beforeAll(async () => {
    db = await createTestDb();

    const [creator] = await db
      .insert(schema.users)
      .values({ username: 'creator', passwordHash: 'x' })
      .returning({ id: schema.users.id });
    if (!creator) throw new Error('creator insert failed');

    const [game] = await db
      .insert(schema.games)
      .values({
        name: 'Snapshot Test',
        startDate: '2026-01-01T00:00:00.000Z',
        endDate: '2027-01-01T00:00:00.000Z',
        startingBalance: 10000,
        status: 'active',
        createdBy: creator.id,
      })
      .returning({ id: schema.games.id });
    if (!game) throw new Error('game insert failed');
    gameId = game.id;

    // Three players with distinct portfolio values so rank ordering is unambiguous.
    const [p1] = await db
      .insert(schema.users)
      .values({ username: 'p1', passwordHash: 'x' })
      .returning({ id: schema.users.id });
    const [p2] = await db
      .insert(schema.users)
      .values({ username: 'p2', passwordHash: 'x' })
      .returning({ id: schema.users.id });
    const [p3] = await db
      .insert(schema.users)
      .values({ username: 'p3', passwordHash: 'x' })
      .returning({ id: schema.users.id });
    if (!p1 || !p2 || !p3) throw new Error('player insert failed');

    await db.insert(schema.gamePlayers).values([
      { gameId, userId: p1.id, cashBalance: 15000 },
      { gameId, userId: p2.id, cashBalance: 10000 },
      { gameId, userId: p3.id, cashBalance: 8000 },
    ]);
  });

  it('writes one snapshot row per player with rank from the leaderboard', async () => {
    const entries = await recordSnapshot(db, gameId);
    expect(entries).toHaveLength(3);

    const rows = await db
      .select()
      .from(schema.portfolioSnapshots)
      .where(eq(schema.portfolioSnapshots.gameId, gameId));

    expect(rows).toHaveLength(3);

    const byUsername = new Map<string, (typeof rows)[number] & { username: string }>();
    for (const r of rows) {
      const [gp] = await db
        .select({ username: schema.users.username })
        .from(schema.gamePlayers)
        .innerJoin(schema.users, eq(schema.gamePlayers.userId, schema.users.id))
        .where(eq(schema.gamePlayers.id, r.gamePlayerId));
      if (!gp) throw new Error('username lookup failed');
      byUsername.set(gp.username, { ...r, username: gp.username });
    }

    expect(byUsername.get('p1')?.rank).toBe(1);
    expect(byUsername.get('p1')?.totalValue).toBe(15000);
    expect(byUsername.get('p2')?.rank).toBe(2);
    expect(byUsername.get('p3')?.rank).toBe(3);
  });

  it('returns empty array and writes nothing for a game with no players', async () => {
    const [creator] = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.username, 'creator'));
    if (!creator) throw new Error('creator lookup failed');

    const [emptyGame] = await db
      .insert(schema.games)
      .values({
        name: 'Empty',
        startDate: '2026-01-01T00:00:00.000Z',
        endDate: '2027-01-01T00:00:00.000Z',
        startingBalance: 10000,
        status: 'active',
        createdBy: creator.id,
      })
      .returning({ id: schema.games.id });
    if (!emptyGame) throw new Error('empty game insert failed');

    const result = await recordSnapshot(db, emptyGame.id);
    expect(result).toEqual([]);

    const rows = await db
      .select()
      .from(schema.portfolioSnapshots)
      .where(eq(schema.portfolioSnapshots.gameId, emptyGame.id));
    expect(rows).toHaveLength(0);
  });
});

describe('recordSnapshot – position_high_water integration', () => {
  let db: Db;
  beforeEach(async () => {
    db = (await createTestDb()) as unknown as Db;
  });

  it('refreshes position_high_water marks for every player with holdings', async () => {
    const [u] = await db
      .insert(schema.users)
      .values({ username: `u-${Math.random().toString(36).slice(2)}`, passwordHash: 'x' })
      .returning();
    const [g] = await db
      .insert(schema.games)
      .values({
        name: 'g',
        startDate: '2020-01-01T00:00:00.000Z',
        endDate: '2099-01-01T00:00:00.000Z',
        startingBalance: 10000,
        createdBy: u!.id,
        status: 'active',
      })
      .returning();
    const [gp] = await db
      .insert(schema.gamePlayers)
      .values({ gameId: g!.id, userId: u!.id, cashBalance: 10000 })
      .returning();
    await db.insert(schema.portfolios).values({
      gamePlayerId: gp!.id,
      symbol: 'AAPL',
      quantity: 5,
      avgCostBasis: 100,
      openedAt: '2026-05-27T00:00:00.000Z',
    });
    await db.insert(schema.stockPriceCache).values({
      symbol: 'AAPL',
      price: 120,
      change: 0,
      changePercent: 0,
      fetchedAt: '2026-05-27T00:00:00.000Z',
    });

    await recordSnapshot(db, g!.id, new EventBus());

    const [marks] = await db
      .select({
        peakPnlPct: schema.positionHighWater.peakPnlPct,
        peakValue: schema.positionHighWater.peakValue,
      })
      .from(schema.positionHighWater)
      .where(
        and(
          eq(schema.positionHighWater.gamePlayerId, gp!.id),
          eq(schema.positionHighWater.symbol, 'AAPL'),
        ),
      );
    expect(marks).toBeDefined();
    // price 120, avgCostBasis 100 → pnlPct = 120/100 - 1 = 0.2
    expect(marks!.peakPnlPct).toBeCloseTo(0.2);
    // peak value = 120 × 5 = 600
    expect(marks!.peakValue).toBe(600);
  });
});

describe('recordSnapshotsForActiveGames', () => {
  it('snapshots only games with status=active', async () => {
    const db = await createTestDb();

    // Unique usernames — createTestDb() shares state across calls in the same file.
    const [creator] = await db
      .insert(schema.users)
      .values({ username: 'rsfag_creator', passwordHash: 'x' })
      .returning({ id: schema.users.id });
    const [p] = await db
      .insert(schema.users)
      .values({ username: 'rsfag_p', passwordHash: 'x' })
      .returning({ id: schema.users.id });
    if (!creator || !p) throw new Error('user insert failed');

    const [activeGame] = await db
      .insert(schema.games)
      .values({
        name: 'Active',
        startDate: '2026-01-01T00:00:00.000Z',
        endDate: '2027-01-01T00:00:00.000Z',
        startingBalance: 10000,
        status: 'active',
        createdBy: creator.id,
      })
      .returning({ id: schema.games.id });
    const [pendingGame] = await db
      .insert(schema.games)
      .values({
        name: 'Pending',
        startDate: '2030-01-01T00:00:00.000Z',
        endDate: '2031-01-01T00:00:00.000Z',
        startingBalance: 10000,
        status: 'pending',
        createdBy: creator.id,
      })
      .returning({ id: schema.games.id });
    const [endedGame] = await db
      .insert(schema.games)
      .values({
        name: 'Ended',
        startDate: '2025-01-01T00:00:00.000Z',
        endDate: '2025-06-01T00:00:00.000Z',
        startingBalance: 10000,
        status: 'ended',
        createdBy: creator.id,
      })
      .returning({ id: schema.games.id });
    if (!activeGame || !pendingGame || !endedGame) throw new Error('game insert failed');

    // Add the same player to all three so an empty-game short-circuit can't
    // explain a missing row.
    await db.insert(schema.gamePlayers).values([
      { gameId: activeGame.id, userId: p.id, cashBalance: 10000 },
      { gameId: pendingGame.id, userId: p.id, cashBalance: 10000 },
      { gameId: endedGame.id, userId: p.id, cashBalance: 10000 },
    ]);

    await recordSnapshotsForActiveGames(db);

    // Scope to the three games under test — `createTestDb()` shares state
    // across tests in the same file, so a global count would include rows
    // from sibling tests.
    const fromActive = await db
      .select()
      .from(schema.portfolioSnapshots)
      .where(eq(schema.portfolioSnapshots.gameId, activeGame.id));
    const fromPending = await db
      .select()
      .from(schema.portfolioSnapshots)
      .where(eq(schema.portfolioSnapshots.gameId, pendingGame.id));
    const fromEnded = await db
      .select()
      .from(schema.portfolioSnapshots)
      .where(eq(schema.portfolioSnapshots.gameId, endedGame.id));

    expect(fromActive).toHaveLength(1);
    expect(fromPending).toHaveLength(0);
    expect(fromEnded).toHaveLength(0);
  });
});

describe('recordSnapshot – open bracket order', () => {
  it('records a bracketed position once, not once per open leg', async () => {
    const db = await createTestDb();
    const [user] = await db
      .insert(schema.users)
      .values({ username: 'snap-bracket', passwordHash: 'x' })
      .returning({ id: schema.users.id });
    if (!user) throw new Error('user insert failed');
    const [game] = await db
      .insert(schema.games)
      .values({
        name: 'Snapshot Bracket',
        startDate: '2026-01-01T00:00:00.000Z',
        endDate: '2027-01-01T00:00:00.000Z',
        startingBalance: 10000,
        status: 'active',
        createdBy: user.id,
      })
      .returning({ id: schema.games.id });
    if (!game) throw new Error('game insert failed');
    const [gp] = await db
      .insert(schema.gamePlayers)
      .values({ gameId: game.id, userId: user.id, cashBalance: 9000 })
      .returning({ id: schema.gamePlayers.id });
    if (!gp) throw new Error('game player insert failed');

    // The state a filled long bracket leaves behind: the shares are in
    // `portfolios`, and both exit legs rest as working sells for the same 10.
    await db.insert(schema.portfolios).values({
      gamePlayerId: gp.id,
      symbol: 'SNPB',
      quantity: 10,
      avgCostBasis: 100,
    });
    const [entry] = await db
      .insert(schema.trades)
      .values({
        gamePlayerId: gp.id,
        symbol: 'SNPB',
        direction: 'buy',
        quantity: 10,
        status: 'executed',
        bracketRole: 'entry',
        price: 100,
      })
      .returning({ id: schema.trades.id });
    if (!entry) throw new Error('entry insert failed');
    await db.insert(schema.trades).values([
      {
        gamePlayerId: gp.id,
        symbol: 'SNPB',
        direction: 'sell',
        quantity: 10,
        status: 'working',
        orderType: 'limit',
        limitPrice: 120,
        parentTradeId: entry.id,
        bracketRole: 'take_profit',
      },
      {
        gamePlayerId: gp.id,
        symbol: 'SNPB',
        direction: 'sell',
        quantity: 10,
        status: 'working',
        orderType: 'stop',
        stopPrice: 90,
        parentTradeId: entry.id,
        bracketRole: 'stop_loss',
      },
    ]);
    await db
      .insert(schema.stockPriceCache)
      .values({ symbol: 'SNPB', price: 101, change: 0, changePercent: 0 });

    const entries = await recordSnapshot(db, game.id);
    expect(entries[0]?.totalValue).toBe(9000 + 10 * 101);

    const [snapshot] = await db
      .select({ totalValue: schema.portfolioSnapshots.totalValue })
      .from(schema.portfolioSnapshots)
      .where(eq(schema.portfolioSnapshots.gamePlayerId, gp.id));
    expect(Number(snapshot?.totalValue)).toBe(9000 + 10 * 101);

    const [stats] = await db
      .select({ peak: schema.gamePlayerStats.peakPortfolioValue })
      .from(schema.gamePlayerStats)
      .where(eq(schema.gamePlayerStats.gamePlayerId, gp.id));
    expect(Number(stats?.peak)).toBe(9000 + 10 * 101);
  });
});
