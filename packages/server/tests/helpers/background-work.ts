import type { FastifyInstance } from 'fastify';
import { BackgroundWork } from '../../src/workers/background-work.js';

/**
 * Gives a bare Fastify app (one not built by `buildApp`) the `backgroundWork`
 * its socket routes register their revalidation sweeps on. Call before
 * registering those routes. It is disabled, as under `disableBackgroundWork`, so
 * only jobs that run when disabled start; it starts on `ready`/`listen` and stops on close.
 */
export function decorateBackgroundWork(app: FastifyInstance): BackgroundWork {
  const work = new BackgroundWork({ enabled: false, logger: app.log });
  app.decorate('backgroundWork', work);
  app.addHook('onReady', async () => {
    await work.start();
  });
  app.addHook('onClose', async () => {
    await work.stop();
  });
  return work;
}
