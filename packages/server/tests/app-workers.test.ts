import { describe, it, expect } from 'vitest';
import { buildApp } from '../src/app.js';
import { RuntimeConfig } from '../src/config/runtime-config.js';
import { createTestDb } from './helpers/app.js';
import { MockStockProvider } from './helpers/mock-provider.js';
import { MockMarketStatusProvider } from './helpers/mock-market-status.js';

async function appWith(disableBackgroundWork: boolean, cfg = RuntimeConfig.fromEnvironment()) {
  return buildApp({
    logger: false,
    db: await createTestDb(),
    provider: new MockStockProvider(),
    marketStatusProvider: new MockMarketStatusProvider(),
    runtimeConfig: cfg,
    disableBackgroundWork,
    limits: { disabled: true },
    disableRateLimit: true,
    loginThrottle: { disabled: true },
    llmClient: null,
  });
}

describe('buildApp background work', () => {
  it('starts every loop in a stated order and stops them all on close', async () => {
    const app = await appWith(false);
    try {
      expect(app.backgroundWork.running()).toEqual([
        'ws-revalidation',
        'global-ws-revalidation',
        'indices-broadcaster',
        'ws-heartbeat',
        'price-poller',
        'pending-orders',
        'portfolio-snapshot',
        'discover',
        'usage-rollup',
        'stock-analysis-prune',
      ]);
    } finally {
      await app.close();
    }
    expect(app.backgroundWork.running()).toEqual([]);
  });

  // The same worker fills limit/stop/bracket orders and expires day orders, so
  // gating it on pending mode left resting orders immortal under the default.
  it('starts the pending-orders worker outside pending mode', async () => {
    const app = await appWith(false, RuntimeConfig.fromEnvironment({ MARKET_HOURS_MODE: 'instant' }));
    try {
      expect(app.backgroundWork.running()).toContain('pending-orders');
    } finally {
      await app.close();
    }
  });

  // The sweeps are access controls, and the suites that test revocation build
  // their apps with disableBackgroundWork.
  it('starts only the two WebSocket revalidation sweeps under disableBackgroundWork', async () => {
    const app = await appWith(true);
    try {
      expect(app.backgroundWork.running()).toEqual(['ws-revalidation', 'global-ws-revalidation']);
    } finally {
      await app.close();
    }
  });
});
