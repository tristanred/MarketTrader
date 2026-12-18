import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { and, eq, isNotNull } from 'drizzle-orm';
import { createTestAppWithDb, registerAdmin } from '../helpers/app.js';
import { schema } from '../../src/db/index.js';

/**
 * A game's end must carry its effects (final snapshot, finale achievements)
 * whichever request is the first to observe the end date passing.
 */
describe('end of game, observed first by any route', () => {
  let app: FastifyInstance;
  let db: Awaited<ReturnType<typeof createTestAppWithDb>>['db'];
  let adminToken: string;
  let seq = 0;

  async function register(prefix: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { username: `${prefix}${++seq}`, password: 'password123' },
    });
    const body = res.json<{ token: string; user: { id: string } }>();
    return { token: body.token, userId: body.user.id };
  }

  /**
   * Two players in a running public game, then the end date moved into the
   * past behind the app's back: the stored status still reads `active`,
   * exactly as it does in production once the clock passes `endDate`.
   */
  async function gameThatHasJustEnded() {
    const alice = await register('end-a');
    const bob = await register('end-b');
    const created = await app.inject({
      method: 'POST',
      url: '/games',
      headers: { Authorization: `Bearer ${alice.token}` },
      payload: {
        name: 'Finale',
        startDate: '2026-01-01T00:00:00.000Z',
        endDate: '2099-01-01T00:00:00.000Z',
        startingBalance: 10_000,
      },
    });
    const gameId = created.json<{ id: string }>().id;
    await app.inject({
      method: 'POST',
      url: `/games/${gameId}/join`,
      headers: { Authorization: `Bearer ${bob.token}` },
    });
    // Alice leads, so the ranking has a single, known champion.
    await db
      .update(schema.gamePlayers)
      .set({ cashBalance: 12_000 })
      .where(and(eq(schema.gamePlayers.gameId, gameId), eq(schema.gamePlayers.userId, alice.userId)));
    await db
      .update(schema.games)
      .set({ endDate: '2026-02-01T00:00:00.000Z' })
      .where(eq(schema.games.id, gameId));
    const [stored] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
    expect(stored?.status).toBe('active');
    return { gameId, alice, bob };
  }

  async function storedStatus(gameId: string) {
    const [row] = await db.select({ status: schema.games.status }).from(schema.games).where(eq(schema.games.id, gameId));
    return row?.status;
  }

  async function finalSnapshotRows(gameId: string) {
    return db.select().from(schema.portfolioSnapshots).where(eq(schema.portfolioSnapshots.gameId, gameId));
  }

  async function championUnlocks(gameId: string) {
    return db
      .select()
      .from(schema.achievementProgress)
      .where(
        and(
          eq(schema.achievementProgress.gameId, gameId),
          eq(schema.achievementProgress.achievementKey, 'champion'),
          isNotNull(schema.achievementProgress.unlockedAt),
        ),
      );
  }

  /** The end-of-game effects ran, and ran once. */
  async function expectFinaleRanOnce(gameId: string) {
    await vi.waitFor(async () => {
      expect(await championUnlocks(gameId)).toHaveLength(1);
    }, { timeout: 2_000 });
    // One final snapshot row per player — a second observer that also ran the
    // effects would add a second pair.
    expect(await finalSnapshotRows(gameId)).toHaveLength(2);
  }

  function ok(res: LightMyRequestResponse) {
    expect(res.statusCode, res.body).toBeLessThan(300);
  }

  beforeAll(async () => {
    ({ app, db } = await createTestAppWithDb());
    ({ token: adminToken } = await registerAdmin(app, 'end-admin'));
  });
  afterAll(() => app.close());

  it('GET /games/:id', async () => {
    const { gameId, alice } = await gameThatHasJustEnded();
    ok(await app.inject({ method: 'GET', url: `/games/${gameId}`, headers: { Authorization: `Bearer ${alice.token}` } }));
    expect(await storedStatus(gameId)).toBe('ended');
    await expectFinaleRanOnce(gameId);
  });

  it('GET /games', async () => {
    const { gameId, alice } = await gameThatHasJustEnded();
    ok(await app.inject({ method: 'GET', url: '/games', headers: { Authorization: `Bearer ${alice.token}` } }));
    expect(await storedStatus(gameId)).toBe('ended');
    // Any later observer sees no change, so nothing can make up for it.
    ok(await app.inject({ method: 'GET', url: `/games/${gameId}`, headers: { Authorization: `Bearer ${alice.token}` } }));
    await expectFinaleRanOnce(gameId);
  });

  it('GET /games/browse', async () => {
    const { gameId, alice } = await gameThatHasJustEnded();
    const carol = await register('end-c');
    ok(await app.inject({ method: 'GET', url: '/games/browse', headers: { Authorization: `Bearer ${carol.token}` } }));
    expect(await storedStatus(gameId)).toBe('ended');
    ok(await app.inject({ method: 'GET', url: `/games/${gameId}`, headers: { Authorization: `Bearer ${alice.token}` } }));
    await expectFinaleRanOnce(gameId);
  });

  it('GET /public/featured-games (unauthenticated login page)', async () => {
    const { gameId, alice } = await gameThatHasJustEnded();
    ok(await app.inject({ method: 'GET', url: '/public/featured-games' }));
    expect(await storedStatus(gameId)).toBe('ended');
    ok(await app.inject({ method: 'GET', url: `/games/${gameId}`, headers: { Authorization: `Bearer ${alice.token}` } }));
    await expectFinaleRanOnce(gameId);
  });

  it('GET /admin/games/:id', async () => {
    const { gameId, alice } = await gameThatHasJustEnded();
    ok(await app.inject({ method: 'GET', url: `/admin/games/${gameId}`, headers: { Authorization: `Bearer ${adminToken}` } }));
    expect(await storedStatus(gameId)).toBe('ended');
    ok(await app.inject({ method: 'GET', url: `/games/${gameId}`, headers: { Authorization: `Bearer ${alice.token}` } }));
    await expectFinaleRanOnce(gameId);
  });

  it('PATCH /admin/games/:id moving endDate into the past', async () => {
    const { gameId, alice } = await gameThatHasJustEnded();
    // Put the end back in the future first, so the admin edit is what ends it.
    await db.update(schema.games).set({ endDate: '2099-01-01T00:00:00.000Z' }).where(eq(schema.games.id, gameId));
    ok(await app.inject({
      method: 'PATCH',
      url: `/admin/games/${gameId}`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { endDate: '2026-02-01T00:00:00.000Z' },
    }));
    expect(await storedStatus(gameId)).toBe('ended');
    ok(await app.inject({ method: 'GET', url: `/games/${gameId}`, headers: { Authorization: `Bearer ${alice.token}` } }));
    await expectFinaleRanOnce(gameId);
  });

  // ── Admin force-status: `ended` is final, and reaching it runs the finale once ──

  it('admin force-end runs the finale once, and no later observer repeats it', async () => {
    const { gameId, alice } = await gameThatHasJustEnded();
    await db.update(schema.games).set({ endDate: '2099-01-01T00:00:00.000Z' }).where(eq(schema.games.id, gameId));
    ok(await app.inject({
      method: 'POST',
      url: `/admin/games/${gameId}/status`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { status: 'ended' },
    }));
    expect(await storedStatus(gameId)).toBe('ended');
    await db.update(schema.games).set({ endDate: '2026-02-01T00:00:00.000Z' }).where(eq(schema.games.id, gameId));
    ok(await app.inject({ method: 'GET', url: `/games/${gameId}`, headers: { Authorization: `Bearer ${alice.token}` } }));
    await expectFinaleRanOnce(gameId);
  });

  it('admin forcing an ended game back to active is refused with 409, and the finale stays single', async () => {
    const { gameId, alice } = await gameThatHasJustEnded();
    ok(await app.inject({ method: 'GET', url: `/games/${gameId}`, headers: { Authorization: `Bearer ${alice.token}` } }));
    await expectFinaleRanOnce(gameId);
    const res = await app.inject({
      method: 'POST',
      url: `/admin/games/${gameId}/status`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { status: 'active' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'game_ended', message: expect.any(String) });
    ok(await app.inject({ method: 'GET', url: `/games/${gameId}`, headers: { Authorization: `Bearer ${alice.token}` } }));
    expect(await storedStatus(gameId)).toBe('ended');
    expect(await finalSnapshotRows(gameId)).toHaveLength(2);
  });

  it('admin forcing a status the dates contradict is refused with 409', async () => {
    const { gameId } = await gameThatHasJustEnded();
    await db.update(schema.games).set({ endDate: '2099-01-01T00:00:00.000Z' }).where(eq(schema.games.id, gameId));
    const res = await app.inject({
      method: 'POST',
      url: `/admin/games/${gameId}/status`,
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { status: 'pending' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'status_contradicts_dates', datesSay: 'active', message: expect.any(String) });
    expect(await storedStatus(gameId)).toBe('active');
  });

  it('POST /games refuses dates wholly in the past, so no game ends during creation', async () => {
    const solo = await register('end-solo');
    const res = await app.inject({
      method: 'POST',
      url: '/games',
      headers: { Authorization: `Bearer ${solo.token}` },
      payload: {
        name: 'Already over',
        startDate: '2020-01-01T00:00:00.000Z',
        endDate: '2020-02-01T00:00:00.000Z',
        startingBalance: 10_000,
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toMatch(/endDate must be in the future/);
    const owned = await db.select().from(schema.games).where(eq(schema.games.createdBy, solo.userId));
    expect(owned).toHaveLength(0);
  });

  it('two concurrent observers run the effects once', async () => {
    const { gameId, alice, bob } = await gameThatHasJustEnded();
    const [a, b] = await Promise.all([
      app.inject({ method: 'GET', url: `/games/${gameId}`, headers: { Authorization: `Bearer ${alice.token}` } }),
      app.inject({ method: 'GET', url: `/games/${gameId}`, headers: { Authorization: `Bearer ${bob.token}` } }),
    ]);
    ok(a);
    ok(b);
    expect(a.json<{ status: string }>().status).toBe('ended');
    expect(b.json<{ status: string }>().status).toBe('ended');
    await expectFinaleRanOnce(gameId);
  });
});
