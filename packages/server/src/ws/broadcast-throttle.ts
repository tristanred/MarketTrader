/**
 * Runs a per-key action at most once per interval without losing the last
 * request: a key that has been quiet runs at once, and requests that arrive
 * inside the interval collapse into one run at its end.
 *
 * The trailing run is the point. Dropping requests inside the interval instead
 * leaves every client with standings that miss the last trade of a burst,
 * until some later trade happens to refresh them.
 */
export class BroadcastThrottle {
  private readonly lastRun = new Map<string, number>();
  private readonly scheduled = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly intervalMs: number,
    private readonly run: (key: string) => void,
  ) {}

  request(key: string): void {
    if (this.scheduled.has(key)) return;
    const wait = (this.lastRun.get(key) ?? -Infinity) + this.intervalMs - Date.now();
    if (wait <= 0) {
      this.fire(key);
      return;
    }
    const timer = setTimeout(() => {
      this.scheduled.delete(key);
      this.fire(key);
    }, wait);
    // A pending broadcast must not hold the process open at shutdown.
    timer.unref();
    this.scheduled.set(key, timer);
  }

  /** Cancels every scheduled run. Call when the app closes. */
  close(): void {
    for (const timer of this.scheduled.values()) clearTimeout(timer);
    this.scheduled.clear();
  }

  private fire(key: string): void {
    this.lastRun.set(key, Date.now());
    this.run(key);
  }
}
