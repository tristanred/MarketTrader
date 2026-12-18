declare function Fastify(o: unknown): any;
declare function startPricePoller(): { stop(): Promise<void> };
declare function startDiscoverWorker(): { stop(): Promise<void> };
declare function startPortfolioSnapshotWorker(): { stop(): Promise<void> };
declare function startPendingOrdersWorker(): { stop(): Promise<void> };
declare function startWsHeartbeat(): { stop(): void };
declare class Engine {
  start(): void;
  stop(): void;
}
declare class Feed {
  startPolling(): void;
  stop(): void;
  describe(): string;
}
declare class Broadcaster {
  start(): Promise<void>;
  stop(): void;
}
declare function startIntervalWorker(name: string, tick: () => Promise<void>, ms: number): { stop(): Promise<void> };
declare class BackgroundWork {
  constructor(o: { enabled: boolean });
  add(name: string, start: () => unknown): void;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export async function buildApp(disableBackgroundWork: boolean) {
  const app = Fastify({});

  // OK: method start paired with stop on the same object.
  const engine = new Engine();
  engine.start();
  app.addHook('onClose', async () => {
    engine.stop();
  });

  // BAD: started, never stopped.
  const broadcaster = new Broadcaster();
  if (!disableBackgroundWork) {
    await broadcaster.start();
  }

  if (!disableBackgroundWork) {
    // OK: nested in an if, handle stopped in an onClose hook.
    const poller = startPricePoller();
    app.addHook('onClose', async () => {
      await poller.stop();
    });

    // BAD: onClose stops a different variable.
    const discoverWorker = startDiscoverWorker();
    const other = startPortfolioSnapshotWorker();
    app.addHook('onClose', async () => {
      await other.stop();
    });

    // BAD: handle discarded.
    startPendingOrdersWorker();

    // BAD: stopped, but not from an onClose hook.
    const heartbeat = startWsHeartbeat();
    heartbeat.stop();

    // OK: interval cleared on close.
    const tick = setInterval(() => {}, 60_000);
    app.addHook('onClose', async () => {
      clearInterval(tick);
    });

    // BAD: interval never cleared.
    const leaked = setInterval(() => {}, 1000);

    // OK: stopped through an optional call.
    const maybeWorker = startDiscoverWorker();
    app.addHook('onClose', async () => {
      await maybeWorker?.stop();
    });
  }

  // OK: a start* method paired with stop on the same object.
  const feed = new Feed();
  feed.startPolling();
  app.addHook('onClose', async () => {
    feed.stop();
  });

  // BAD: a start* method never stopped.
  const feed2 = new Feed();
  feed2.startPolling();

  // OK: not a background start (no receiver variable to own it).
  new Feed().describe();

  const work = new BackgroundWork({ enabled: !disableBackgroundWork });

  // OK: the factory returns the start's own handle.
  work.add('poller', () => startPricePoller());
  work.add('tick', () => startIntervalWorker('tick', async () => {}, 60_000));

  // OK: a method start whose receiver the factory returns.
  work.add('broadcaster', async () => {
    const b = new Broadcaster();
    await b.start();
    return b;
  });

  // OK: a wrapper whose stop releases the stored handle.
  work.add('discover', () => {
    const w = startDiscoverWorker();
    return {
      stop: async () => {
        await w.stop();
      },
    };
  });

  // BAD: started inside a factory, handle discarded.
  work.add('pending', () => {
    startPendingOrdersWorker();
    return { stop() {} };
  });

  // BAD: started inside a factory, stored, but the returned stop ignores it.
  work.add('heartbeat', () => {
    const hb = startWsHeartbeat();
    return { stop() {} };
  });

  // OK: the registry itself is started and stopped on close.
  await work.start();
  app.addHook('onClose', async () => {
    await work.stop();
  });

  // BAD: a registry that is started but never stopped.
  const orphan = new BackgroundWork({ enabled: true });
  orphan.add('snapshot', () => startPortfolioSnapshotWorker());
  await orphan.start();

  return app;
}
