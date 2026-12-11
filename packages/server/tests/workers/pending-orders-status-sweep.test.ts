import { describe, it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb } from '../helpers/app.js';
import { schema } from '../../src/db/index.js';
import type { Db } from '../../src/db/index.js';
import { EventBus } from '../../src/events/bus.js';
import type { GameEndedEvent } from '../../src/events/types.js';
import { GameLifecycle } from '../../src/services/game-lifecycle.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { runPendingOrdersTick } from '../../src/workers/pending-orders.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import { MockMarketStatusProvider } from '../helpers/mock-market-status.js';

describe('runPendingOrdersTick — status sweep', () => {
  it('ends a game whose end date has passed though no request observed it', async () => {
    const db = (await createTestDb()) as unknown as Db;
    const [user] = await db
      .insert(schema.users)
      .values({ username: 'sweep-owner', passwordHash: 'x' })
      .returning({ id: schema.users.id });
    const [game] = await db
      .insert(schema.games)
      .values({
        name: 'over',
        startDate: '2020-01-01T00:00:00.000Z',
        endDate: '2020-02-01T00:00:00.000Z',
        startingBalance: 10_000,
        status: 'active',
        createdBy: user!.id,
      })
      .returning({ id: schema.games.id });
    await db.insert(schema.gamePlayers).values({ gameId: game!.id, userId: user!.id, cashBalance: 10_000 });

    const bus = new EventBus();
    const ended: GameEndedEvent[] = [];
    bus.on('game.ended', (e) => {
      ended.push(e);
    });
    const config = RuntimeConfig.fromEnvironment();
    await runPendingOrdersTick({
      db,
      provider: new MockStockProvider(),
      marketStatusProvider: new MockMarketStatusProvider(),
      bus,
      lifecycle: new GameLifecycle({ db, bus, config }),
      config,
    });

    const [row] = await db.select({ status: schema.games.status }).from(schema.games).where(eq(schema.games.id, game!.id));
    expect(row?.status).toBe('ended');
    expect(ended.map((e) => e.gameId)).toEqual([game!.id]);
  });
});
