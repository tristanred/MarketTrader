import os from 'node:os';
import path from 'node:path';
import { defineConfig } from '@playwright/test';

// A file DB rather than `:memory:`: registration no longer grants any group, so
// the admin fixture has to write the membership itself, and libsql's in-memory
// mode is private to the server process. A fresh path per run keeps each run as
// clean as `:memory:` was. Workers inherit this, so `fixtures/base.ts` finds it.
const E2E_DATABASE_FILE =
  process.env['E2E_DATABASE_FILE'] ??
  path.join(os.tmpdir(), `markettrader-e2e-${Date.now()}-${process.pid}.db`);
process.env['E2E_DATABASE_FILE'] = E2E_DATABASE_FILE;

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  retries: 1,
  // A stray `test.only` would turn a green CI run into one that ran a single test.
  forbidOnly: !!process.env['CI'],
  // `github` puts failures on the pull request's diff; the HTML report is what CI uploads.
  reporter: [[process.env['CI'] ? 'github' : 'line'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://127.0.0.1:5173',
    headless: true,
    trace: 'on-first-retry',
  },
  webServer: [
    {
      command: 'pnpm --filter @markettrader/server exec tsx src/index.ts',
      url: 'http://127.0.0.1:3000/health',
      reuseExistingServer: false,
      timeout: 60_000,
      cwd: '../..',
      env: {
        DATABASE_URL: E2E_DATABASE_FILE,
        JWT_SECRET: 'e2e-test-secret-key-for-playwright-only-not-prod',
        CORS_ORIGIN: 'http://127.0.0.1:5173',
        PORT: '3000',
        NODE_ENV: 'test',
        // Every outside dependency is a mock a spec can steer through the
        // server's /__e2e routes (`world` in fixtures/base.ts): prices, the
        // market session, and the LLM behind stock analysis (ADR-021).
        STOCK_PROVIDER: 'mock',
        MARKET_STATUS_PROVIDER: 'mock',
        LLM_PROVIDER: 'mock',
        MARKET_HOURS_MODE: 'instant',
        // A price or session a spec sets must be what the very next request
        // sees, so neither cache may hold the old value.
        STOCK_CACHE_TTL_MS: '1',
        MARKET_STATUS_CACHE_TTL_MS: '1',
        // Resting orders fill, and market-closed orders settle, on this tick.
        PENDING_ORDERS_TICK_MS: '500',
        // Fast Discover worker so a freshly created game gets its list within a test.
        DISCOVER_REFRESH_INTERVAL_MS: '1000',
        // E2E specs register many accounts from one IP and create games freely;
        // limits get their own coverage in the server suite.
        LIMITS_ENABLED: 'false',
        // A developer's shell key must never make e2e spend OpenRouter budget.
        // LLM_PROVIDER=mock already ignores it; this keeps it out of the process.
        OPENROUTER_API_KEY: '',
      },
    },
    {
      command: 'pnpm --filter @markettrader/frontend dev',
      url: 'http://127.0.0.1:5173',
      reuseExistingServer: false,
      timeout: 60_000,
      cwd: '../..',
      env: {
        // Vite reads the workspace-root .env (see `envDir` in vite.config.ts),
        // so without this an e2e run would inherit whatever the developer has
        // configured — emitting browser telemetry into their collector, or
        // retrying POSTs against a dead one. Pin it off so e2e is hermetic.
        VITE_OTEL_EXPORTER_URL: '',
        // Same for PostHog, with a worse failure mode: e2e activity would land
        // in the real project as product analytics. The server side needs no
        // pin — PostHog is always off under NODE_ENV=test.
        VITE_POSTHOG_KEY: '',
      },
    },
  ],
});
