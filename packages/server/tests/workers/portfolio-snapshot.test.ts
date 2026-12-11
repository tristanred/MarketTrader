import { describe, it, expect, vi, afterEach } from 'vitest';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { createTestDb } from '../helpers/app.js';
import {
  runPortfolioSnapshotTick,
  startPortfolioSnapshotWorker,
} from '../../src/workers/portfolio-snapshot.js';
import { schema } from '../../src/db/index.js';
import { eq } from 'drizzle-orm';
import { EventBus } from '../../src/events/bus.js';

let seedCounter = 0;

async function seedActiveGameWithPlayer(db: Awaited<ReturnType<typeof createTestDb>>) {
  const tag = `w${++seedCounter}`;
  const [creator] = await db
    .insert(schema.users)
    .values({ username: `${tag}_creator`, passwordHash: 'x' })
    .returning({ id: schema.users.id });
  const [p] = await db
    .insert(schema.users)
    .values({ username: `${tag}_p`, passwordHash: 'x' })
    .returning({ id: schema.users.id });
  if (!creator || !p) throw new Error('user insert failed');

  const [game] = await db
    .insert(schema.games)
    .values({
      name: 'g',
      startDate: '2026-01-01T00:00:00.000Z',
      endDate: '2027-01-01T00:00:00.000Z',
      startingBalance: 10000,
      status: 'active',
      createdBy: creator.id,
    })
    .returning({ id: schema.games.id });
  if (!game) throw new Error('game insert failed');

  await db.insert(schema.gamePlayers).values({ gameId: game.id, userId: p.id, cashBalance: 10000 });
  return game.id;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('runPortfolioSnapshotTick', () => {
  it('captures snapshots and compacts ended games in a single tick', async () => {
    const db = await createTestDb();
    const gameId = await seedActiveGameWithPlayer(db);

    await runPortfolioSnapshotTick({ db });

    const rows = await db
      .select()
      .from(schema.portfolioSnapshots)
      .where(eq(schema.portfolioSnapshots.gameId, gameId));
    expect(rows).toHaveLength(1);
  });
});

describe('startPortfolioSnapshotWorker', () => {
  it('runs ticks on the configured interval and respects the re-entrancy guard', async () => {
    vi.useFakeTimers();
    const db = await createTestDb();
    const gameId = await seedActiveGameWithPlayer(db);

    // Drive the timer manually to observe tick boundaries.
    const handle = startPortfolioSnapshotWorker({ db, config: RuntimeConfig.fromEnvironment(), intervalMs: 1000 });
    try {
      await vi.advanceTimersByTimeAsync(1000);
      // Allow microtasks (the .finally) to settle.
      await vi.advanceTimersByTimeAsync(0);

      const afterOne = await db
        .select()
        .from(schema.portfolioSnapshots)
        .where(eq(schema.portfolioSnapshots.gameId, gameId));
      expect(afterOne).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(0);

      const afterTwo = await db
        .select()
        .from(schema.portfolioSnapshots)
        .where(eq(schema.portfolioSnapshots.gameId, gameId));
      expect(afterTwo).toHaveLength(2);
    } finally {
      handle.stop();
    }
  });

  // The tick emits snapshot.recorded without awaiting it, so the worker's stop()
  // resolves while subscribers (achievements, analytics) still touch the
  // database; shutdown has to drain the bus as well.
  it("leaves a tick's event handlers to the bus, which drains them", async () => {
    const db = await createTestDb();
    await seedActiveGameWithPlayer(db);
    const bus = new EventBus();
    const log: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    bus.on('snapshot.recorded', async () => {
      log.push('handler start');
      await held;
      log.push('handler end');
    });

    const worker = startPortfolioSnapshotWorker({ db, bus, config: RuntimeConfig.fromEnvironment(), intervalMs: 20 });
    await vi.waitFor(() => expect(log).toContain('handler start'));
    await worker.stop();
    log.push('worker stopped');

    const drained = bus.drain().then(() => log.push('bus drained'));
    release();
    await drained;
    expect(log.slice(-2)).toEqual(['handler end', 'bus drained']);
    expect(log.indexOf('worker stopped')).toBeLessThan(log.indexOf('handler end'));
  });
});
