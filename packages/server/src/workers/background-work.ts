import type { FastifyBaseLogger } from 'fastify';
import { startIntervalWorker } from './interval-worker.js';

/** What a background task's start returns: a handle whose `stop` drains any work in flight. */
export interface Stoppable {
  stop(): void | Promise<void>;
}

interface Task {
  name: string;
  start: () => Stoppable | Promise<Stoppable>;
}

/**
 * The one owner of an app's background loops. Tasks are registered by name,
 * started together in registration order by {@link BackgroundWork.start}, and
 * stopped in reverse order by {@link BackgroundWork.stop}, each stop awaited
 * before the next so a loop never outlives something it uses.
 *
 * A disabled instance accepts registrations and starts nothing — the switch
 * tests use to build an app with no timers.
 *
 * A periodic job registers with {@link BackgroundWork.every}; {@link BackgroundWork.add}
 * is for a task with its own start or stop work around the loop.
 */
export class BackgroundWork {
  private readonly tasks: Task[] = [];
  private readonly started: Array<{ name: string; handle: Stoppable }> = [];
  private phase: 'registering' | 'started' | 'stopped' = 'registering';

  /** `logger` receives every tick that rejects in a job registered with {@link every}. */
  constructor(
    private readonly options: { enabled: boolean; logger: Pick<FastifyBaseLogger, 'error'> },
  ) {}

  /** Registers a task. Throws if `name` is taken or {@link start} has already run. */
  add(name: string, start: () => Stoppable | Promise<Stoppable>): void {
    if (this.phase !== 'registering') {
      throw new Error(`background task "${name}" registered after start()`);
    }
    if (this.tasks.some((t) => t.name === name)) {
      throw new Error(`background task "${name}" registered twice`);
    }
    this.tasks.push({ name, start });
  }

  /**
   * Registers a periodic job on {@link startIntervalWorker}: ticks never overlap,
   * a rejected tick is logged under `name` and the next still runs, the timer is
   * unref'd, and stop waits for a tick in flight. Pass `intervalMs` as a getter to
   * re-read a live option; `immediate` runs the first tick at start.
   */
  every(
    name: string,
    intervalMs: number | (() => number),
    tick: () => Promise<void>,
    options: { immediate?: boolean } = {},
  ): void {
    this.add(name, () =>
      startIntervalWorker(
        name,
        tick,
        intervalMs,
        (err) => this.options.logger.error({ err, worker: name }, 'background tick failed'),
        options,
      ),
    );
  }

  /**
   * Starts every task in registration order (none when disabled). If a start
   * throws, the tasks already started are stopped in reverse and the error is
   * rethrown, so a failed boot leaves nothing running.
   */
  async start(): Promise<void> {
    if (this.phase !== 'registering') throw new Error('background work already started');
    this.phase = 'started';
    if (!this.options.enabled) return;
    for (const task of this.tasks) {
      try {
        this.started.push({ name: task.name, handle: await task.start() });
      } catch (err) {
        try {
          await this.stop();
        } catch (stopErr) {
          throw new AggregateError([err, stopErr], `background task "${task.name}" failed to start`);
        }
        throw err;
      }
    }
  }

  /**
   * Stops every started task in reverse start order, awaiting each. A failing
   * stop does not prevent the rest; the failures are thrown together as an
   * `AggregateError` once all have run. Safe to call more than once.
   */
  async stop(): Promise<void> {
    this.phase = 'stopped';
    const errors: unknown[] = [];
    for (const { handle } of this.started.splice(0).reverse()) {
      try {
        await handle.stop();
      } catch (err) {
        errors.push(err);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'background work did not stop cleanly');
  }

  /** Names of the tasks currently running, in start order. */
  running(): readonly string[] {
    return this.started.map((s) => s.name);
  }
}
