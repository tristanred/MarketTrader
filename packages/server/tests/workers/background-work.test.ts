import { describe, it, expect, vi, afterEach } from 'vitest';
import { BackgroundWork, type Stoppable } from '../../src/workers/background-work.js';

const quiet = { error: () => {} };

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
    const work = new BackgroundWork({ enabled: true, logger: quiet });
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
    const work = new BackgroundWork({ enabled: true, logger: quiet });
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
    const work = new BackgroundWork({ enabled: false, logger: quiet });
    work.add('a', task('a'));
    await work.start();
    expect(log).toEqual([]);
    expect(work.running()).toEqual([]);
    await work.stop();
  });

  it('starts only the tasks that run when disabled on a disabled instance, and stops them in reverse', async () => {
    const { log, task } = recorder();
    const work = new BackgroundWork({ enabled: false, logger: quiet });
    work.add('a', task('a'), { runsWhenDisabled: true });
    work.add('loop', task('loop'));
    work.add('b', task('b'), { runsWhenDisabled: true });
    await work.start();
    expect(log).toEqual(['start a', 'start b']);
    expect(work.running()).toEqual(['a', 'b']);

    log.length = 0;
    await work.stop();
    expect(log).toEqual(['stopping b', 'stopped b', 'stopping a', 'stopped a']);
    expect(work.running()).toEqual([]);
  });

  it('starts every task, flagged or not, on an enabled instance', async () => {
    const { log, task } = recorder();
    const work = new BackgroundWork({ enabled: true, logger: quiet });
    work.add('a', task('a'), { runsWhenDisabled: true });
    work.add('loop', task('loop'));
    await work.start();
    expect(log).toEqual(['start a', 'start loop']);
    await work.stop();
  });

  it('awaits an async start before starting the next task', async () => {
    const order: string[] = [];
    const work = new BackgroundWork({ enabled: true, logger: quiet });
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
    const work = new BackgroundWork({ enabled: true, logger: quiet });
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
    const work = new BackgroundWork({ enabled: true, logger: quiet });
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
    const work = new BackgroundWork({ enabled: true, logger: quiet });
    work.add('a', () => ({ stop: () => {} }));
    expect(() => work.add('a', () => ({ stop: () => {} }))).toThrow(/registered twice/);
    await work.start();
    expect(() => work.add('late', () => ({ stop: () => {} }))).toThrow(/after start/);
    await expect(work.start()).rejects.toThrow(/already started/);
    await work.stop();
    await work.stop();
  });
});

describe('BackgroundWork.every', () => {
  afterEach(() => vi.useRealTimers());

  it('ticks on its interval from start() and not after stop()', async () => {
    vi.useFakeTimers();
    const tick = vi.fn(async () => {});
    const work = new BackgroundWork({ enabled: true, logger: quiet });
    work.every('job', 1000, tick);
    await vi.advanceTimersByTimeAsync(5000);
    expect(tick).not.toHaveBeenCalled();

    await work.start();
    expect(work.running()).toEqual(['job']);
    await vi.advanceTimersByTimeAsync(3000);
    expect(tick).toHaveBeenCalledTimes(3);

    await work.stop();
    await vi.advanceTimersByTimeAsync(3000);
    expect(tick).toHaveBeenCalledTimes(3);
  });

  it('runs the first tick at start with immediate', async () => {
    vi.useFakeTimers();
    const tick = vi.fn(async () => {});
    const work = new BackgroundWork({ enabled: true, logger: quiet });
    work.every('job', 60_000, tick, { immediate: true });
    await work.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(tick).toHaveBeenCalledTimes(1);
    await work.stop();
  });

  it('re-reads a getter interval, so a live override applies without a restart', async () => {
    vi.useFakeTimers();
    let interval = 1000;
    const tick = vi.fn(async () => {});
    const work = new BackgroundWork({ enabled: true, logger: quiet });
    work.every('job', () => interval, tick);
    await work.start();
    await vi.advanceTimersByTimeAsync(500);
    interval = 100; // the wait armed at start still ends at t=1000
    await vi.advanceTimersByTimeAsync(1000);
    expect(tick).toHaveBeenCalledTimes(6); // 1000, then 1100 … 1500
    await work.stop();
  });

  it('logs a rejected tick under the job name and keeps the loop running', async () => {
    vi.useFakeTimers();
    const logger = { error: vi.fn() };
    const boom = new Error('boom');
    const tick = vi.fn(async () => {
      throw boom;
    });
    const work = new BackgroundWork({ enabled: true, logger });
    work.every('job', 1000, tick);
    await work.start();
    await vi.advanceTimersByTimeAsync(2000);
    await work.stop();
    expect(tick).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledWith({ err: boom, worker: 'job' }, 'background tick failed');
  });

  it('stop() waits for the tick in flight', async () => {
    vi.useFakeTimers();
    const log: string[] = [];
    let release!: () => void;
    const work = new BackgroundWork({ enabled: true, logger: quiet });
    work.every('job', 1000, async () => {
      log.push('tick start');
      await new Promise<void>((r) => {
        release = r;
      });
      log.push('tick end');
    });
    await work.start();
    await vi.advanceTimersByTimeAsync(1000);
    const stopped = work.stop().then(() => log.push('stopped'));
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(['tick start']);
    release();
    await stopped;
    expect(log).toEqual(['tick start', 'tick end', 'stopped']);
  });

  it('starts nothing when disabled', async () => {
    vi.useFakeTimers();
    const tick = vi.fn(async () => {});
    const work = new BackgroundWork({ enabled: false, logger: quiet });
    work.every('job', 1000, tick, { immediate: true });
    await work.start();
    await vi.advanceTimersByTimeAsync(5000);
    expect(tick).not.toHaveBeenCalled();
    await work.stop();
  });

  it('ticks a job that runs when disabled on a disabled instance, and stop() still waits for its tick', async () => {
    vi.useFakeTimers();
    const log: string[] = [];
    let release!: () => void;
    const loop = vi.fn(async () => {});
    const work = new BackgroundWork({ enabled: false, logger: quiet });
    work.every('loop', 1000, loop);
    work.every(
      'sweep',
      1000,
      async () => {
        log.push('tick start');
        await new Promise<void>((r) => {
          release = r;
        });
        log.push('tick end');
      },
      { runsWhenDisabled: true },
    );
    await work.start();
    expect(work.running()).toEqual(['sweep']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(loop).not.toHaveBeenCalled();

    const stopped = work.stop().then(() => log.push('stopped'));
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(['tick start']);
    release();
    await stopped;
    expect(log).toEqual(['tick start', 'tick end', 'stopped']);
  });
});
