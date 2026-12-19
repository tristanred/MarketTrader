import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Scenario, ScenarioResult } from './scenario.js';

const resultsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../bench-results');

/** One scenario's outcome as it is saved. */
export interface ScenarioReport extends ScenarioResult {
  name: string;
  kind: Scenario['kind'];
}

/** A whole load run as written to `bench-results/load-<label>.json`. */
export interface LoadReport {
  startedAt: string;
  node: string;
  platform: string;
  durationSeconds: number;
  connections: number;
  sockets: number;
  smoke: boolean;
  scenarios: ScenarioReport[];
}

const reportFile = (label: string) => path.join(resultsDir, `load-${label}.json`);

/** Writes the run under `label`; an unlabelled run is kept as `last`. */
export function saveReport(label: string, report: LoadReport): string {
  mkdirSync(resultsDir, { recursive: true });
  const file = reportFile(label);
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  return file;
}

/** A run saved earlier under `label`, or undefined when there is none. */
export function loadReport(label: string): LoadReport | undefined {
  const file = reportFile(label);
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as LoadReport) : undefined;
}

function format(value: number): string {
  if (!Number.isFinite(value)) return '-';
  if (Number.isInteger(value) && Math.abs(value) < 100) return String(value);
  if (Math.abs(value) >= 100) return Math.round(value).toLocaleString('en-US');
  return value.toFixed(Math.abs(value) >= 10 ? 1 : 2);
}

function change(now: number, before: number | undefined): string {
  if (before === undefined || before === 0 || !Number.isFinite(before)) return '';
  const pct = ((now - before) / before) * 100;
  return ` (${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%)`;
}

function table(rows: string[][]): string {
  const widths = rows[0]?.map((_, col) => Math.max(...rows.map((row) => (row[col] ?? '').length))) ?? [];
  return rows
    .map((row) => row.map((cell, col) => (col === 0 ? cell.padEnd(widths[col] ?? 0) : cell.padStart(widths[col] ?? 0))).join('  '))
    .join('\n');
}

/**
 * Prints the HTTP scenarios as one table and each WebSocket scenario as a
 * block of its own metrics. With a `baseline`, every figure carries
 * its change against the same scenario and metric there; a scenario or metric
 * the baseline lacks is printed bare.
 */
export function printReport(report: LoadReport, baseline?: LoadReport): void {
  const before = new Map(baseline?.scenarios.map((s) => [s.name, s.metrics]));
  const cell = (scenario: ScenarioReport, metric: string): string => {
    const value = scenario.metrics[metric];
    return value === undefined ? '' : format(value) + change(value, before.get(scenario.name)?.[metric]);
  };

  const http = report.scenarios.filter((s) => s.kind === 'http');
  if (http.length > 0) {
    const scenarios = http;
    const metricNames = [...new Set(scenarios.flatMap((s) => Object.keys(s.metrics)))];
    const rows = [
      ['scenario', ...metricNames, ''],
      ...scenarios.map((s) => [
        s.name,
        ...metricNames.map((metric) => cell(s, metric)),
        s.failures.length > 0 ? 'FAILED' : '',
      ]),
    ];
    console.log('\nHTTP scenarios');
    console.log(table(rows));
  }

  // Each WebSocket scenario measures something different, so each gets its own
  // block rather than a column in a table that would be mostly empty.
  const ws = report.scenarios.filter((s) => s.kind === 'ws');
  if (ws.length > 0) console.log('\nWebSocket scenarios');
  for (const scenario of ws) {
    console.log(`${scenario.name}${scenario.failures.length > 0 ? '  FAILED' : ''}`);
    const rows = Object.keys(scenario.metrics).map((metric) => [`  ${metric}`, cell(scenario, metric)]);
    if (rows.length > 0) console.log(table(rows));
  }
  for (const scenario of report.scenarios) {
    for (const failure of scenario.failures) console.error(`FAILED ${scenario.name}: ${failure}`);
  }
}
