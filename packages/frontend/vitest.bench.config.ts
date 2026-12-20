import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { buildInfoDefines, readBuildInfo } from '../../scripts/build-info.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const resultsDir = path.resolve(here, '../../bench-results');
const resultFile = (label: string) => path.join(resultsDir, `frontend-${label}.json`);

// Standalone rather than derived from vite.config.ts: the benchmarks call
// exported logic in node, so the React plugin, the dev proxy and jsdom have no
// part in them.
export default defineConfig({
  define: buildInfoDefines(readBuildInfo(process.cwd())),
  resolve: {
    alias: {
      '@': path.resolve(here, './src'),
    },
  },
  test: {
    globals: false,
    environment: 'node',
    // One file at a time: two files timing each other's CPU measure nothing.
    fileParallelism: false,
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
