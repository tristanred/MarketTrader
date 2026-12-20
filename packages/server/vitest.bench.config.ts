import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { buildInfoDefines, readBuildInfo } from '../../scripts/build-info.mjs';

const resultsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bench-results');
const resultFile = (label: string) => path.join(resultsDir, `server-${label}.json`);

export default defineConfig({
  define: buildInfoDefines(readBuildInfo(process.cwd())),
  test: {
    globals: false,
    environment: 'node',
    // One file at a time: two files timing each other's CPU measure nothing.
    fileParallelism: false,
    globalSetup: ['bench/helpers/global-setup.ts'],
    setupFiles: ['bench/helpers/setup-db.ts'],
    hookTimeout: 300_000,
    env: {
      JWT_SECRET: 'bench-secret-not-used-in-production',
      STOCK_PROVIDER: 'mock',
      MARKET_STATUS_PROVIDER: 'mock',
      LIMITS_ENABLED: 'false',
      GAME_MAX_DURATION_DAYS: '100000',
      GAME_MAX_START_DELAY_DAYS: '100000',
    },
    // A row is a test (Vitest 5), and it lasts as long as its timing window plus the
    // statistics over its samples: seconds for the fastest rows, not the 5 s default.
    testTimeout: 300_000,
    // Always written: `scripts/bench.mjs` reads it to compare two runs and to find
    // rows that timed nothing.
    reporters: ['default', 'json'],
    outputFile: { json: resultFile(process.env.BENCH_SAVE ?? 'last') },
    benchmark: {
      include: ['bench/**/*.bench.ts'],
    },
  },
});
