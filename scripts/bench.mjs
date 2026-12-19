// Runs the benchmark suites (docs/benchmarks.md).
//
//   pnpm bench [filters...]        in-process benchmarks (server, then frontend)
//   pnpm bench:load [...]          load scenarios against a real server process
//   pnpm bench:smoke               every benchmark once; checks they run, times nothing
//
//   --save <label>      keep the results as bench-results/<suite>-<label>.json
//   --compare <label>   show the change against results saved under that label
//   --smoke             one iteration each
//   --all               in-process and load
//
// Anything else is passed on: file-name filters to Vitest, options to the load runner.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const resultsDir = path.join(root, 'bench-results');

const args = process.argv.slice(2);
function takeFlag(name) {
  const at = args.indexOf(name);
  if (at === -1) return false;
  args.splice(at, 1);
  return true;
}
function takeValue(name) {
  const at = args.indexOf(name);
  if (at === -1) return undefined;
  const value = args[at + 1];
  if (value === undefined || value.startsWith('--')) {
    console.error(`${name} needs a label`);
    process.exit(2);
  }
  args.splice(at, 2);
  return value;
}

const all = takeFlag('--all');
const load = takeFlag('--load') || all;
const inProcess = !load || all;
const smoke = takeFlag('--smoke');
const save = takeValue('--save');
const compare = takeValue('--compare');

for (const label of [save, compare]) {
  if (label !== undefined && !/^[\w.-]+$/.test(label)) {
    console.error(`"${label}" is not a usable label: letters, digits, "-", "_" and "." only`);
    process.exit(2);
  }
}

const env = {
  ...process.env,
  ...(smoke ? { BENCH_SMOKE: '1' } : {}),
  ...(save ? { BENCH_SAVE: save } : {}),
  ...(compare ? { BENCH_COMPARE: compare } : {}),
};

/**
 * pnpm is a `.cmd` shim on Windows, which only a shell can start, and Node
 * refuses an argument array together with a shell, so the line is built here.
 */
function pnpm(pnpmArgs) {
  const line = ['pnpm', ...pnpmArgs].map((arg) => (/^[\w@/.:=-]+$/.test(arg) ? arg : JSON.stringify(arg))).join(' ');
  const result = spawnSync(line, { cwd: root, env, stdio: 'inherit', shell: true });
  return result.status ?? 1;
}

/**
 * Names of the benchmarks in a Vitest result file that recorded no sample.
 * Vitest's bench mode reports a benchmark that threw as an empty row and still
 * exits 0, so the exit code alone cannot tell a broken benchmark from a fast one.
 */
function benchmarksWithoutSamples(file) {
  const report = JSON.parse(readFileSync(file, 'utf8'));
  const empty = [];
  for (const benchFile of report.files) {
    for (const group of benchFile.groups) {
      for (const benchmark of group.benchmarks) {
        if (!(benchmark.sampleCount > 0)) empty.push(`${group.fullName} > ${benchmark.name}`);
      }
    }
  }
  return empty;
}

function runInProcess(suite) {
  if (compare && !existsSync(path.join(resultsDir, `${suite}-${compare}.json`))) {
    console.error(`No saved ${suite} results under "${compare}". Run with --save ${compare} first.`);
    return 1;
  }
  const resultFile = path.join(resultsDir, `${suite}-${save ?? 'last'}.json`);
  rmSync(resultFile, { force: true });

  console.log(`\n=== ${suite}: in-process benchmarks ===`);
  const status = pnpm([
    '--filter',
    `@markettrader/${suite}`,
    'exec',
    'vitest',
    'bench',
    '--run',
    '--passWithNoTests',
    '--config',
    'vitest.bench.config.ts',
    ...args,
  ]);

  if (!existsSync(resultFile)) {
    if (status === 0) console.log(`(${suite}: no benchmark matched)`);
    return status;
  }
  const empty = benchmarksWithoutSamples(resultFile);
  if (empty.length > 0) {
    console.error(`\n${suite}: ${empty.length} benchmark(s) threw or never ran:`);
    for (const name of empty) console.error(`  - ${name}`);
    return 1;
  }
  return status;
}

function runLoad() {
  console.log('\n=== load scenarios ===');
  return pnpm([
    '--filter',
    '@markettrader/server',
    'exec',
    'tsx',
    'bench/load/run.ts',
    ...(smoke ? ['--smoke'] : []),
    ...(save ? ['--save', save] : []),
    ...(compare ? ['--compare', compare] : []),
    ...(inProcess ? [] : args),
  ]);
}

mkdirSync(resultsDir, { recursive: true });
if (pnpm(['build:shared']) !== 0) process.exit(1);

const failures = [];
if (inProcess) {
  for (const suite of ['server', 'frontend']) {
    if (!existsSync(path.join(root, 'packages', suite, 'vitest.bench.config.ts'))) continue;
    if (runInProcess(suite) !== 0) failures.push(`${suite} in-process benchmarks`);
  }
}
if (load && runLoad() !== 0) failures.push('load scenarios');

if (failures.length > 0) {
  console.error(`\nFailed: ${failures.join(', ')}`);
  process.exit(1);
}
