import { describe, it, expect } from 'vitest';
import { BackgroundWork, type Stoppable } from '../../src/workers/background-work.js';

function recorder() {
  const log: string[] = [];
  const task = (name: string, stopDelayMs = 0) => (): Stoppable => {
    log.push(`start ${name}`);
    return {
      stop: async () => {
        log.push(`stopping ${name}`);
        await new Promise((r) => setTimeout(r, stopDelayMs));
        log.push(`stopped ${name}`);
      },
    };
  };
  return { log, task };
}

describe('BackgroundWork', () => {
  it('starts in registration order and reports what is running', async () => {
    const { log, task } = recorder();
    const work = new BackgroundWork({ enabled: true });
    work.add('a', task('a'));
    work.add('b', task('b'));
    expect(work.running()).toEqual([]);

    await work.start();
    expect(log).toEqual(['start a', 'start b']);
    expect(work.running()).toEqual(['a', 'b']);
    await work.stop();
  });

  it('stops in reverse order, each stop finishing before the next begins', async () => {
    const { log, task } = recorder();
    const work = new BackgroundWork({ enabled: true });
    work.add('a', task('a'));
    work.add('b', task('b', 20));
    await work.start();
    log.length = 0;

    await work.stop();
    expect(log).toEqual(['stopping b', 'stopped b', 'stopping a', 'stopped a']);
    expect(work.running()).toEqual([]);
  });

  it('starts nothing when disabled', async () => {
    const { log, task } = recorder();
    const work = new BackgroundWork({ enabled: false });
    work.add('a', task('a'));
    await work.start();
    expect(log).toEqual([]);
    expect(work.running()).toEqual([]);
    await work.stop();
  });

  it('awaits an async start before starting the next task', async () => {
    const order: string[] = [];
    const work = new BackgroundWork({ enabled: true });
    work.add('slow', async () => {
      await new Promise((r) => setTimeout(r, 10));
      order.push('slow');
      return { stop: () => {} };
    });
    work.add('next', () => {
      order.push('next');
      return { stop: () => {} };
    });
    await work.start();
    expect(order).toEqual(['slow', 'next']);
    await work.stop();
  });

  it('stops what already started when a later start throws, then rethrows', async () => {
    const { log, task } = recorder();
    const work = new BackgroundWork({ enabled: true });
    work.add('a', task('a'));
    work.add('broken', () => {
      throw new Error('settings unreadable');
    });
    work.add('c', task('c'));

    await expect(work.start()).rejects.toThrow('settings unreadable');
    expect(log).toEqual(['start a', 'stopping a', 'stopped a']);
    expect(work.running()).toEqual([]);
  });

  it('runs every stop even when one fails, then reports the failures', async () => {
    const { log, task } = recorder();
    const work = new BackgroundWork({ enabled: true });
    work.add('a', task('a'));
    work.add('failing', () => ({
      stop: () => {
        throw new Error('flush failed');
      },
    }));
    await work.start();
    log.length = 0;

    const err = await work.stop().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AggregateError);
    expect((err as AggregateError).errors.map((e: Error) => e.message)).toEqual(['flush failed']);
    expect(log).toEqual(['stopping a', 'stopped a']);
  });

  it('refuses a duplicate name and a registration after start', async () => {
    const work = new BackgroundWork({ enabled: true });
    work.add('a', () => ({ stop: () => {} }));
    expect(() => work.add('a', () => ({ stop: () => {} }))).toThrow(/registered twice/);
    await work.start();
    expect(() => work.add('late', () => ({ stop: () => {} }))).toThrow(/after start/);
    await expect(work.start()).rejects.toThrow(/already started/);
    await work.stop();
    await work.stop();
  });
});
