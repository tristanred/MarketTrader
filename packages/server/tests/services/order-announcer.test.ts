import { describe, it, expect, vi, afterEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { WorkingOrder, WsServerEvent } from '@markettrader/shared';
import { createTestDb } from '../helpers/app.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import { schema } from '../../src/db/index.js';
import type { Db } from '../../src/db/index.js';
import { EventBus } from '../../src/events/bus.js';
import type { DomainEvent } from '../../src/events/types.js';
import { GameClientRegistry } from '../../src/ws/registry.js';
import { executeTrade } from '../../src/services/trade.js';
import { OrderAnnouncer, type OrderAnnouncerDeps } from '../../src/services/order-announcer.js';

/** Records every send instead of writing to sockets; `to` is the user for a send to one player. */
class RecordingRegistry extends GameClientRegistry {
  readonly sent: Array<{ gameId: string; to?: string; event: WsServerEvent }> = [];
  failOn: string | null = null;
  override broadcast(gameId: string, event: WsServerEvent): void {
    if (event.event === this.failOn) throw new Error(`broadcast of ${event.event} failed`);
    this.sent.push({ gameId, event });
  }
  override sendToPlayer(gameId: string, userId: string, event: WsServerEvent): void {
    if (event.event === this.failOn) throw new Error(`send of ${event.event} failed`);
    this.sent.push({ gameId, to: userId, event });
  }
  names(): string[] {
    return this.sent.map((s) => s.event.event);
  }
}

function recordingLogger(): { logger: FastifyBaseLogger; errors: string[] } {
  const errors: string[] = [];
  const noop = () => {};
  const logger = {
    error: (_obj: unknown, msg: string) => errors.push(msg),
    warn: noop, info: noop, debug: noop, trace: noop, fatal: noop, silent: noop,
    level: 'error',
    child: () => logger,
  } as unknown as FastifyBaseLogger;
  return { logger, errors };
}

async function seed() {
  const db = (await createTestDb()) as unknown as Db;
  const tag = Math.random().toString(36).slice(2, 10);
  const [user] = await db
    .insert(schema.users)
    .values({ username: `ann_${tag}`, passwordHash: 'x' })
    .returning({ id: schema.users.id });
  const [game] = await db
    .insert(schema.games)
    .values({
      name: `ann_${tag}`,
      startDate: '2020-01-01T00:00:00.000Z',
      endDate: '2099-01-01T00:00:00.000Z',
      startingBalance: 10_000,
      status: 'active',
      createdBy: user!.id,
    })
    .returning({ id: schema.games.id });
  const [gp] = await db
    .insert(schema.gamePlayers)
    .values({ gameId: game!.id, userId: user!.id, cashBalance: 10_000 })
    .returning({ id: schema.gamePlayers.id });
  return { db, userId: user!.id, gameId: game!.id, gamePlayerId: gp!.id };
}

function setup(overrides: Partial<OrderAnnouncerDeps> = {}) {
  return seed().then((s) => {
    const registry = new RecordingRegistry();
    const bus = new EventBus();
    const emitted: DomainEvent[] = [];
    for (const type of ['trade.executed', 'holdings.changed', 'position.closed', 'snapshot.recorded'] as const) {
      bus.on(type, (e) => void emitted.push(e));
    }
    const { logger, errors } = recordingLogger();
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 100 });
    const announcer = new OrderAnnouncer({
      db: s.db, provider, registry, bus, logger, leaderboardThrottleMs: 0, ...overrides,
    });
    const fill = (direction: 'buy' | 'sell' = 'buy') =>
      executeTrade(s.db, { gamePlayerId: s.gamePlayerId, symbol: 'AAPL', direction, quantity: 1, price: 100 });
    return { ...s, registry, emitted, errors, announcer, fill };
  });
}

describe('OrderAnnouncer', () => {
  it('announces a placement as one order_placed per order, to the owner only', async () => {
    const { announcer, registry, gamePlayerId, gameId, userId } = await setup();
    const orders = [{ id: 'a' }, { id: 'b' }] as WorkingOrder[];
    await announcer.announce({ kind: 'placed', gamePlayerId, orders });
    expect(registry.sent).toEqual([
      { gameId, to: userId, event: { event: 'order_placed', data: { playerId: userId, order: orders[0] } } },
      { gameId, to: userId, event: { event: 'order_placed', data: { playerId: userId, order: orders[1] } } },
    ]);
  });

  it('announces a cancel as one order_cancelled per order, each with its own reason, to the owner only', async () => {
    const { announcer, registry, gamePlayerId, userId } = await setup();
    await announcer.announce({
      kind: 'cancelled',
      orders: [
        { tradeId: 'a', gamePlayerId, reason: 'admin_cancel' },
        { tradeId: 'b', gamePlayerId, reason: 'PARENT_CANCELLED' },
      ],
    });
    expect(registry.sent.map((s) => s.to)).toEqual([userId, userId]);
    expect(registry.sent.map((s) => s.event)).toEqual([
      { event: 'order_cancelled', data: { playerId: userId, tradeId: 'a', reason: 'admin_cancel' } },
      { event: 'order_cancelled', data: { playerId: userId, tradeId: 'b', reason: 'PARENT_CANCELLED' } },
    ]);
  });

  it('announces a trigger as order_triggered, to the owner only', async () => {
    const { announcer, registry, gamePlayerId, gameId, userId } = await setup();
    await announcer.announce({ kind: 'triggered', gamePlayerId, tradeId: 'a', triggerPrice: 12 });
    expect(registry.sent).toEqual([
      { gameId, to: userId, event: { event: 'order_triggered', data: { playerId: userId, tradeId: 'a', triggerPrice: 12 } } },
    ]);
  });

  it('announces a fill: trade.executed and trade_executed at once, then holdings events, a snapshot and leaderboard_update', async () => {
    const { announcer, registry, emitted, fill, gameId, userId } = await setup();
    const result = await fill();
    await announcer.announce({ kind: 'filled', result, origin: 'admin' });

    expect(registry.names()).toEqual(['trade_executed']);
    expect(emitted.map((e) => e.type)).toEqual(['trade.executed']);
    expect(emitted[0]).toMatchObject({ gameId, tradeId: result.trade.id, origin: 'admin', price: 100 });

    await announcer.settled();
    expect(registry.names()).toEqual(['trade_executed', 'leaderboard_update']);
    // The trade to its owner only; the board to the whole game.
    expect(registry.sent.map((s) => s.to)).toEqual([userId, undefined]);
    expect(registry.sent[0]!.event).toEqual({
      event: 'trade_executed',
      data: { playerId: userId, symbol: 'AAPL', direction: 'buy', quantity: 1, price: 100, executedAt: result.trade.executedAt },
    });
    expect(emitted.map((e) => e.type)).toEqual(
      expect.arrayContaining(['holdings.changed', 'snapshot.recorded']),
    );
  });

  it('emits position.closed for a sell fill', async () => {
    const { announcer, emitted, fill } = await setup();
    await fill('buy');
    await announcer.announce({ kind: 'filled', result: await fill('sell'), origin: 'player' });
    await announcer.settled();
    expect(emitted.map((e) => e.type)).toContain('position.closed');
  });

  describe('leaderboard throttle (controlled time)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });
    const boardsHeld = (a: OrderAnnouncer) => (a as unknown as { boards: Map<string, unknown> }).boards.size;
    const boardsSent = (r: RecordingRegistry) => r.names().filter((n) => n === 'leaderboard_update').length;

    it('defers a refresh inside the window to its end instead of dropping it, once for a whole burst', async () => {
      const { announcer, registry, fill } = await setup({ leaderboardThrottleMs: 1_000 });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      await announcer.announce({ kind: 'filled', result: await fill(), origin: 'player' });
      await announcer.settled();
      expect(boardsSent(registry)).toBe(1);

      for (let i = 0; i < 3; i++) await announcer.announce({ kind: 'filled', result: await fill(), origin: 'player' });
      await announcer.settled();
      expect(boardsSent(registry)).toBe(1);

      await vi.advanceTimersByTimeAsync(999);
      expect(boardsSent(registry)).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await announcer.settled();
      expect(boardsSent(registry)).toBe(2);
      expect(registry.names().at(-1)).toBe('leaderboard_update');
    });

    it('forgets a game once its window has passed with nothing owed', async () => {
      const { announcer, registry, fill } = await setup({ leaderboardThrottleMs: 1_000 });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      await announcer.announce({ kind: 'filled', result: await fill(), origin: 'player' });
      await announcer.settled();
      await announcer.announce({ kind: 'filled', result: await fill(), origin: 'player' });
      await vi.advanceTimersByTimeAsync(1_000);
      await announcer.settled();
      expect(boardsSent(registry)).toBe(2);
      expect(boardsHeld(announcer)).toBe(1);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(boardsHeld(announcer)).toBe(0);
    });
  });

  it('close() drops a refresh still waiting out the throttle', async () => {
    const { announcer, registry, fill } = await setup({ leaderboardThrottleMs: 60_000 });
    await announcer.announce({ kind: 'filled', result: await fill(), origin: 'player' });
    await announcer.settled();
    await announcer.announce({ kind: 'filled', result: await fill(), origin: 'player' });
    await announcer.close();
    expect(registry.names().filter((n) => n === 'leaderboard_update')).toHaveLength(1);
  });

  it('never rejects: a failed announce or refresh is logged at error', async () => {
    const { announcer, registry, errors, fill, gamePlayerId } = await setup();
    registry.failOn = 'order_cancelled';
    await expect(
      announcer.announce({ kind: 'cancelled', orders: [{ tradeId: 'a', gamePlayerId, reason: 'USER_CANCELLED' }] }),
    ).resolves.toBeUndefined();
    registry.failOn = 'leaderboard_update';
    await announcer.announce({ kind: 'filled', result: await fill(), origin: 'player' });
    await announcer.settled();
    expect(errors).toEqual(['announcing an order outcome failed', 'leaderboard refresh failed']);
  });

  it('announces nothing for a player that no longer exists', async () => {
    const { announcer, registry, errors } = await setup();
    await announcer.announce({ kind: 'cancelled', orders: [{ tradeId: 'a', gamePlayerId: 'gone', reason: 'USER_CANCELLED' }] });
    expect(registry.sent).toEqual([]);
    expect(errors).toEqual([]);
  });
});
