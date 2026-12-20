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
 * The rows of a Vitest JSON report, keyed by bench file and row name. A row is a
 * test; `hz` is its benchmark's operations per second, or undefined when the
 * test timed nothing.
 */
function readRows(file) {
  const report = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(report.testResults)) {
    console.error(`${path.basename(file)} was saved under Vitest 4, whose results this cannot read. Save it again.`);
    process.exit(1);
  }
  const rows = new Map();
  for (const benchFile of report.testResults) {
    // From `bench/` on, so a run saved from another checkout still lines up.
    const filePath = benchFile.name.replaceAll('\\', '/');
    const fileName = filePath.slice(filePath.lastIndexOf('/bench/') + 1);
    for (const row of benchFile.assertionResults) {
      const name = [...row.ancestorTitles, row.title].join(' > ');
      const task = (row.benchmarks ?? []).flatMap((benchmark) => benchmark.tasks)[0];
      const sampled = task?.latency?.samplesCount > 0;
      rows.set(`${fileName} > ${name}`, { fileName, name, status: row.status, hz: sampled ? task.throughput.mean : undefined });
    }
  }
  return rows;
}

/**
 * Names of the rows that passed without timing anything. A row that throws fails
 * its test and the exit code; this catches the one the exit code cannot, a test
 * in a bench file that never ran a benchmark.
 */
function rowsWithoutSamples(rows) {
  return [...rows].filter(([, row]) => row.status === 'passed' && row.hz === undefined).map(([key]) => key);
}

const opsPerSecond = (hz) => hz.toLocaleString('en-US', { maximumFractionDigits: hz < 100 ? 2 : 0 });

/** Prints each row of this run beside the same row of the saved one. Vitest 5 has no compare mode of its own. */
function printComparison(rows, savedRows, label) {
  const lines = [];
  for (const [key, row] of rows) {
    if (row.hz === undefined) continue;
    const saved = savedRows.get(key)?.hz;
    const change = saved === undefined ? 'not in the saved run' : `${row.hz >= saved ? '+' : ''}${((row.hz / saved - 1) * 100).toFixed(1)} %`;
    lines.push([row.fileName, row.name, saved === undefined ? '' : opsPerSecond(saved), opsPerSecond(row.hz), change]);
  }
  const width = (column) => Math.max(...lines.map((line) => line[column].length), 8);
  const [nameWidth, savedWidth, nowWidth] = [width(1), Math.max(width(2), label.length), width(3)];
  console.log(`\nOperations per second against "${label}" (a positive change is faster)`);
  let fileName;
  for (const line of lines) {
    if (line[0] !== fileName) {
      fileName = line[0];
      console.log(`\n${fileName}`);
      console.log(`  ${'row'.padEnd(nameWidth)}  ${label.padStart(savedWidth)}  ${'this run'.padStart(nowWidth)}  change`);
    }
    console.log(`  ${line[1].padEnd(nameWidth)}  ${line[2].padStart(savedWidth)}  ${line[3].padStart(nowWidth)}  ${line[4]}`);
  }
}

function runInProcess(suite) {
  const savedFile = compare && path.join(resultsDir, `${suite}-${compare}.json`);
  if (savedFile && !existsSync(savedFile)) {
    console.error(`No saved ${suite} results under "${compare}". Run with --save ${compare} first.`);
    return 1;
  }
  const resultFile = path.join(resultsDir, `${suite}-${save ?? 'last'}.json`);
  // Read before the run: `--save x --compare x` replaces the file it compares against.
  const savedRows = savedFile ? readRows(savedFile) : undefined;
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
  const rows = readRows(resultFile);
  if (savedRows) printComparison(rows, savedRows, compare);
  const empty = rowsWithoutSamples(rows);
  if (empty.length > 0) {
    console.error(`\n${suite}: ${empty.length} row(s) timed nothing:`);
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
