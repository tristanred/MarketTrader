import { describe, it, expect, beforeAll, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestDb } from '../helpers/app.js';
import { schema } from '../../src/db/index.js';
import type { Db } from '../../src/db/index.js';
import { EventBus } from '../../src/events/bus.js';
import type { DomainEvent } from '../../src/events/types.js';
import { GameLifecycle, type NewGame } from '../../src/services/game-lifecycle.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';

const RUNNING = { startDate: '2026-01-01T00:00:00.000Z', endDate: '2099-01-01T00:00:00.000Z' };
const UPCOMING = { startDate: '2099-01-01T00:00:00.000Z', endDate: '2099-06-01T00:00:00.000Z' };

function newGame(overrides: Partial<NewGame> = {}): NewGame {
  return {
    name: 'Lifecycle',
    ...UPCOMING,
    startingBalance: 10_000,
    allowShortSelling: false,
    allowLimitOrders: false,
    allowStopOrders: false,
    allowBracketOrders: false,
    allowGTC: false,
    achievementsEnabled: true,
    visibility: 'public',
    ...overrides,
  };
}

describe('GameLifecycle membership', () => {
  let db: Db;
  let seq = 0;

  beforeAll(async () => {
    db = (await createTestDb()) as unknown as Db;
  });

  async function user() {
    const [row] = await db
      .insert(schema.users)
      .values({ username: `member-${++seq}`, passwordHash: 'x' })
      .returning({ id: schema.users.id });
    if (!row) throw new Error('Failed to insert user');
    return row.id;
  }

  function lifecycle(maxPlayers = 100) {
    const bus = new EventBus();
    const events: DomainEvent[] = [];
    for (const type of ['game.created', 'game.started', 'game.ended', 'player.joined'] as const) {
      bus.on(type, (e) => {
        events.push(e);
      });
    }
    const config = RuntimeConfig.fromEnvironment({ GAME_MAX_PLAYERS: maxPlayers });
    return { lc: new GameLifecycle({ db, bus, config }), events };
  }

  async function created(lc: GameLifecycle, creatorId: string, overrides: Partial<NewGame> = {}) {
    const result = await lc.create(newGame(overrides), creatorId);
    if (result.kind !== 'created') throw new Error(`create failed: ${result.kind}`);
    return result.game;
  }

  async function seats(gameId: string) {
    return db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, gameId));
  }

  const admitAll = { admit: async () => {} };

  // ── create ──────────────────────────────────────────────────────────────────

  describe('create', () => {
    it('inserts the game with an invite code and seats the creator at the starting balance', async () => {
      const { lc } = lifecycle();
      const owner = await user();
      const game = await created(lc, owner, { startingBalance: 7_500 });
      expect(game.inviteCode).toMatch(/^[A-Z0-9]+$/);
      expect(game.createdBy).toBe(owner);
      expect(game.status).toBe('pending');
      const rows = await seats(game.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ userId: owner, cashBalance: 7_500 });
    });

    it('emits game.created then the creator’s player.joined', async () => {
      const { lc, events } = lifecycle();
      const owner = await user();
      const game = await created(lc, owner, { visibility: 'private' });
      expect(events.map((e) => e.type)).toEqual(['game.created', 'player.joined']);
      expect(events[0]).toMatchObject({ gameId: game.id, createdByUserId: owner, visibility: 'private' });
      expect(events[1]).toMatchObject({ gameId: game.id, userId: owner, joinSource: 'creator' });
    });

    // Pinned order: the status transition runs before game.created is sent.
    it('a game created already running is active, and game.started precedes game.created', async () => {
      const { lc, events } = lifecycle();
      const game = await created(lc, await user(), RUNNING);
      expect(game.status).toBe('active');
      expect(events.map((e) => e.type)).toEqual(['game.started', 'game.created', 'player.joined']);
    });

    it('retries an invite-code collision and leaves no half-created game behind', async () => {
      const { lc } = lifecycle();
      const owner = await user();
      const first = await created(lc, owner);
      const codes = await import('../../src/services/invite-code.js');
      const spy = vi.spyOn(codes, 'generateInviteCode');
      spy.mockReturnValueOnce(first.inviteCode!);
      try {
        const second = await created(lc, owner);
        expect(second.inviteCode).not.toBe(first.inviteCode);
        const owned = await db.select().from(schema.games).where(eq(schema.games.createdBy, owner));
        expect(owned).toHaveLength(2);
        const ownerSeats = await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.userId, owner));
        expect(ownerSeats).toHaveLength(2);
      } finally {
        spy.mockRestore();
      }
    });
  });

  // ── join ────────────────────────────────────────────────────────────────────

  describe('join', () => {
    it('seats the player at the starting balance and emits player.joined (public)', async () => {
      const { lc, events } = lifecycle();
      const game = await created(lc, await user(), { startingBalance: 5_000 });
      const joiner = await user();
      const result = await lc.join(game.id, joiner, admitAll);
      expect(result.kind).toBe('joined');
      if (result.kind !== 'joined') return;
      expect(result.player).toMatchObject({ gameId: game.id, userId: joiner, cashBalance: 5_000 });
      expect(events.at(-1)).toMatchObject({ type: 'player.joined', userId: joiner, joinSource: 'public' });
    });

    it('records invite_code as the source when the code is given', async () => {
      const { lc, events } = lifecycle();
      const game = await created(lc, await user());
      await lc.join(game.id, await user(), { inviteCode: game.inviteCode!, ...admitAll });
      expect(events.at(-1)).toMatchObject({ type: 'player.joined', joinSource: 'invite_code' });
    });

    it('refuses an unknown game', async () => {
      const { lc } = lifecycle();
      expect(await lc.join('no-such-game', await user(), admitAll)).toEqual({ kind: 'not_found' });
    });

    it('refuses a private game without its code, or with a wrong one', async () => {
      const { lc } = lifecycle();
      const game = await created(lc, await user(), { visibility: 'private' });
      const joiner = await user();
      expect(await lc.join(game.id, joiner, admitAll)).toEqual({ kind: 'private' });
      expect(await lc.join(game.id, joiner, { inviteCode: 'WRONG', ...admitAll })).toEqual({ kind: 'private' });
      expect((await lc.join(game.id, joiner, { inviteCode: game.inviteCode!, ...admitAll })).kind).toBe('joined');
    });

    it('refuses an ended game — and its end, observed here, runs the finale', async () => {
      const { lc, events } = lifecycle();
      const game = await created(lc, await user(), RUNNING);
      await db.update(schema.games).set({ endDate: '2026-02-01T00:00:00.000Z' }).where(eq(schema.games.id, game.id));
      expect(await lc.join(game.id, await user(), admitAll)).toEqual({ kind: 'ended' });
      expect(events.filter((e) => e.type === 'game.ended')).toHaveLength(1);
    });

    it('refuses a seat already held', async () => {
      const { lc } = lifecycle();
      const owner = await user();
      const game = await created(lc, owner);
      expect(await lc.join(game.id, owner, admitAll)).toEqual({ kind: 'already_joined' });
    });

    it('refuses past GAME_MAX_PLAYERS, the creator holding the first seat', async () => {
      const { lc } = lifecycle(2);
      const game = await created(lc, await user());
      expect((await lc.join(game.id, await user(), admitAll)).kind).toBe('joined');
      expect(await lc.join(game.id, await user(), admitAll)).toEqual({ kind: 'full' });
    });

    it('runs admit only once every refusal of the game itself has passed', async () => {
      const { lc } = lifecycle(1);
      const owner = await user();
      const game = await created(lc, owner);
      const admit = vi.fn(async () => {});
      await lc.join(game.id, owner, { admit });
      await lc.join(game.id, await user(), { admit });
      await lc.join('no-such-game', await user(), { admit });
      expect(admit).not.toHaveBeenCalled();
    });

    it('lets admit refuse: its error propagates and no seat is written', async () => {
      const { lc, events } = lifecycle();
      const game = await created(lc, await user());
      const joiner = await user();
      const before = events.length;
      await expect(
        lc.join(game.id, joiner, { admit: async () => { throw new Error('quota'); } }),
      ).rejects.toThrow('quota');
      expect((await seats(game.id)).some((r) => r.userId === joiner)).toBe(false);
      expect(events.length).toBe(before);
    });
  });

  // ── admin ───────────────────────────────────────────────────────────────────

  describe('addPlayer (admin)', () => {
    it('seats past GAME_MAX_PLAYERS and audits in the same transaction', async () => {
      const { lc } = lifecycle(1);
      const admin = await user();
      const game = await created(lc, await user());
      const target = await user();
      const result = await lc.addPlayer(admin, game.id, target);
      expect(result.kind).toBe('added');
      expect((await seats(game.id)).some((r) => r.userId === target)).toBe(true);
      const audit = await db
        .select()
        .from(schema.adminAuditLog)
        .where(and(eq(schema.adminAuditLog.targetId, game.id), eq(schema.adminAuditLog.action, 'game.add_player')));
      expect(audit).toHaveLength(1);
    });

    // Pinned: an admin-seated player is never announced, so player.joined
    // subscribers (analytics) do not see them.
    it('emits no player.joined', async () => {
      const { lc, events } = lifecycle();
      const game = await created(lc, await user());
      const before = events.length;
      await lc.addPlayer(await user(), game.id, await user());
      expect(events.length).toBe(before);
    });

    // Pinned: unlike join, an ended game still takes a seat.
    it('seats a player in an ended game', async () => {
      const { lc } = lifecycle();
      const game = await created(lc, await user());
      await db.update(schema.games).set({ status: 'ended' }).where(eq(schema.games.id, game.id));
      expect((await lc.addPlayer(await user(), game.id, await user())).kind).toBe('added');
    });

    it('refuses an unknown game, an unknown user and a seat already held', async () => {
      const { lc } = lifecycle();
      const owner = await user();
      const game = await created(lc, owner);
      const admin = await user();
      expect(await lc.addPlayer(admin, 'no-such-game', owner)).toEqual({ kind: 'game_not_found' });
      expect(await lc.addPlayer(admin, game.id, 'no-such-user')).toEqual({ kind: 'user_not_found' });
      expect(await lc.addPlayer(admin, game.id, owner)).toEqual({ kind: 'already_enrolled' });
    });
  });

  describe('forceStatus (admin)', () => {
    const ENDED_PAST = { startDate: '2026-01-01T00:00:00.000Z', endDate: '2026-02-01T00:00:00.000Z' };

    async function stored(gameId: string) {
      const [row] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
      return row?.status;
    }

    async function statusAudits(gameId: string) {
      return db
        .select()
        .from(schema.adminAuditLog)
        .where(and(eq(schema.adminAuditLog.targetId, gameId), eq(schema.adminAuditLog.action, 'game.set_status')));
    }

    const endedEvents = (events: DomainEvent[], gameId: string) =>
      events.filter((e) => e.type === 'game.ended' && e.gameId === gameId);

    it('forcing ended runs the finale once and audits it', async () => {
      const { lc, events } = lifecycle();
      const game = await created(lc, await user(), RUNNING);
      expect(await lc.forceStatus(await user(), game.id, 'ended')).toEqual({ kind: 'changed', status: 'ended' });
      expect(await stored(game.id)).toBe('ended');
      expect(endedEvents(events, game.id)).toHaveLength(1);
      const snapshots = await db.select().from(schema.portfolioSnapshots).where(eq(schema.portfolioSnapshots.gameId, game.id));
      expect(snapshots).toHaveLength(1);
      expect(await statusAudits(game.id)).toHaveLength(1);
    });

    it('a forced end is not undone or repeated by later observations', async () => {
      const { lc, events } = lifecycle();
      const game = await created(lc, await user(), RUNNING);
      await lc.forceStatus(await user(), game.id, 'ended');
      await lc.sweepStatuses();
      const [row] = await db.select().from(schema.games).where(eq(schema.games.id, game.id));
      expect(await lc.recomputeStatus(row!)).toBe('ended');
      expect(endedEvents(events, game.id)).toHaveLength(1);
    });

    it('forcing ended on an ended game changes nothing and runs nothing', async () => {
      const { lc, events } = lifecycle();
      const admin = await user();
      const game = await created(lc, await user(), RUNNING);
      await lc.forceStatus(admin, game.id, 'ended');
      expect(await lc.forceStatus(admin, game.id, 'ended')).toEqual({ kind: 'unchanged', status: 'ended' });
      expect(endedEvents(events, game.id)).toHaveLength(1);
      expect(await statusAudits(game.id)).toHaveLength(1);
    });

    it.each(['active', 'pending'] as const)('refuses to move an ended game back to %s', async (target) => {
      const { lc, events } = lifecycle();
      const game = await created(lc, await user(), RUNNING);
      await lc.forceStatus(await user(), game.id, 'ended');
      expect(await lc.forceStatus(await user(), game.id, target)).toEqual({ kind: 'ended_is_final' });
      expect(await stored(game.id)).toBe('ended');
      await lc.sweepStatuses();
      expect(endedEvents(events, game.id)).toHaveLength(1);
      expect(await statusAudits(game.id)).toHaveLength(1);
    });

    it('refuses a status the dates would undo at the next observation', async () => {
      const { lc } = lifecycle();
      const running = await created(lc, await user(), RUNNING);
      const upcoming = await created(lc, await user(), UPCOMING);
      expect(await lc.forceStatus(await user(), running.id, 'pending')).toEqual({ kind: 'dates_disagree', datesSay: 'active' });
      expect(await lc.forceStatus(await user(), upcoming.id, 'active')).toEqual({ kind: 'dates_disagree', datesSay: 'pending' });
      expect(await stored(running.id)).toBe('active');
      expect(await stored(upcoming.id)).toBe('pending');
      expect(await statusAudits(running.id)).toHaveLength(0);
    });

    it('refuses active on a game whose end date has passed, which the dates say is over', async () => {
      const { lc, events } = lifecycle();
      const game = await created(lc, await user(), RUNNING);
      await db.update(schema.games).set(ENDED_PAST).where(eq(schema.games.id, game.id));
      expect(await lc.forceStatus(await user(), game.id, 'active')).toEqual({ kind: 'dates_disagree', datesSay: 'ended' });
      expect(endedEvents(events, game.id)).toHaveLength(0);
    });

    it('a status the dates agree with is accepted, catching the stored status up with its effects', async () => {
      const { lc, events } = lifecycle();
      const game = await created(lc, await user(), UPCOMING);
      await db.update(schema.games).set(RUNNING).where(eq(schema.games.id, game.id));
      expect(await lc.forceStatus(await user(), game.id, 'active')).toEqual({ kind: 'changed', status: 'active' });
      expect(events.filter((e) => e.type === 'game.started' && e.gameId === game.id)).toHaveLength(1);
      expect(await lc.forceStatus(await user(), game.id, 'active')).toEqual({ kind: 'unchanged', status: 'active' });
    });

    it('a forced end racing a natural end runs the finale once', async () => {
      const { lc, events } = lifecycle();
      const game = await created(lc, await user(), RUNNING);
      await db.update(schema.games).set(ENDED_PAST).where(eq(schema.games.id, game.id));
      await Promise.all([lc.forceStatus(await user(), game.id, 'ended'), lc.sweepStatuses(), lc.recomputeStatus(game)]);
      expect(await stored(game.id)).toBe('ended');
      expect(endedEvents(events, game.id)).toHaveLength(1);
    });

    it('returns not_found for an unknown game', async () => {
      const { lc } = lifecycle();
      expect(await lc.forceStatus(await user(), 'no-such-game', 'ended')).toEqual({ kind: 'not_found' });
    });
  });

  describe('reset (admin)', () => {
    async function withTrade(lc: GameLifecycle) {
      const owner = await user();
      const game = await created(lc, owner, RUNNING);
      const [seat] = await seats(game.id);
      await db.update(schema.gamePlayers).set({ cashBalance: 1_234 }).where(eq(schema.gamePlayers.id, seat!.id));
      await db.insert(schema.trades).values({
        gamePlayerId: seat!.id,
        symbol: 'AAPL',
        direction: 'buy',
        quantity: 1,
        price: 100,
        status: 'executed',
      });
      return { game, seatId: seat!.id };
    }

    it('refuses with has_dependents when trades exist and force is off', async () => {
      const { lc } = lifecycle();
      const { game } = await withTrade(lc);
      expect(await lc.reset(await user(), game.id, false)).toEqual({ kind: 'has_dependents', executedTrades: 1 });
    });

    it('with force, deletes the trades, restores cash and audits', async () => {
      const { lc } = lifecycle();
      const { game, seatId } = await withTrade(lc);
      expect(await lc.reset(await user(), game.id, true)).toEqual({ kind: 'reset' });
      expect(await db.select().from(schema.trades).where(eq(schema.trades.gamePlayerId, seatId))).toHaveLength(0);
      const [seat] = await seats(game.id);
      expect(seat?.cashBalance).toBe(10_000);
      const audit = await db
        .select()
        .from(schema.adminAuditLog)
        .where(and(eq(schema.adminAuditLog.targetId, game.id), eq(schema.adminAuditLog.action, 'game.reset')));
      expect(audit).toHaveLength(1);
    });

    // Pinned: reset is not a way out of `ended`. It wipes trading but leaves
    // the status and every row the finale wrote, so nothing can run it twice.
    it('on an ended game, keeps it ended and leaves the finale as it was', async () => {
      const { lc, events } = lifecycle();
      const { game } = await withTrade(lc);
      await lc.forceStatus(await user(), game.id, 'ended');
      const snapshotsBefore = await db.select().from(schema.portfolioSnapshots).where(eq(schema.portfolioSnapshots.gameId, game.id));
      expect(await lc.reset(await user(), game.id, true)).toEqual({ kind: 'reset' });
      expect(await lc.recomputeStatus({ ...game, status: 'ended' })).toBe('ended');
      await lc.sweepStatuses();
      const [row] = await db.select().from(schema.games).where(eq(schema.games.id, game.id));
      expect(row?.status).toBe('ended');
      const snapshotsAfter = await db.select().from(schema.portfolioSnapshots).where(eq(schema.portfolioSnapshots.gameId, game.id));
      expect(snapshotsAfter).toHaveLength(snapshotsBefore.length);
      expect(events.filter((e) => e.type === 'game.ended' && e.gameId === game.id)).toHaveLength(1);
    });

    it('returns not_found for an unknown game', async () => {
      const { lc } = lifecycle();
      expect(await lc.reset(await user(), 'no-such-game', true)).toEqual({ kind: 'not_found' });
    });
  });
});
