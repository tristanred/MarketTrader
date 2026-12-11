import { describe, it, expect } from 'vitest';
import { EventBus } from '../../src/events/bus.js';
import type { DomainEventOf } from '../../src/events/types.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((r) => {
    release = r;
  });
  return { promise, release };
}

const ended: DomainEventOf<'game.ended'> = {
  type: 'game.ended',
  gameId: 'g',
  endedAt: '2026-01-01T00:00:00.000Z',
  finalRanking: [],
};

describe('EventBus.drain', () => {
  it('resolves at once when nothing is in flight', async () => {
    await new EventBus().drain();
  });

  it('waits for a handler of an emit nobody awaited', async () => {
    const bus = new EventBus();
    const log: string[] = [];
    const g = gate();
    bus.on('game.ended', async () => {
      await g.promise;
      log.push('handled');
    });

    void bus.emit(ended);
    const drained = bus.drain().then(() => log.push('drained'));
    await Promise.resolve();
    expect(log).toEqual([]);
    g.release();
    await drained;
    expect(log).toEqual(['handled', 'drained']);
  });

  // An unlock emits achievement.unlocked from inside a handler.
  it('waits for events that handlers emit while it is draining', async () => {
    const bus = new EventBus();
    const log: string[] = [];
    const g = gate();
    bus.on('game.ended', async () => {
      await g.promise;
      void bus.emit({
        type: 'achievement.unlocked',
        gameId: 'g',
        gamePlayerId: 'p',
        achievementKey: 'k',
        unlockedAt: ended.endedAt,
      });
    });
    bus.on('achievement.unlocked', async () => {
      await new Promise((r) => setTimeout(r, 10));
      log.push('follow-up handled');
    });

    void bus.emit(ended);
    const drained = bus.drain().then(() => log.push('drained'));
    g.release();
    await drained;
    expect(log).toEqual(['follow-up handled', 'drained']);
  });

  it('is not held up by a handler that throws', async () => {
    const bus = new EventBus();
    bus.on('game.ended', async () => {
      throw new Error('boom');
    });
    void bus.emit(ended);
    await bus.drain();
  });
});
