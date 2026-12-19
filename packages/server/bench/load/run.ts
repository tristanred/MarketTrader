import type { WorldSpec } from '../helpers/seed.js';
import { loadReport, printReport, saveReport, type LoadReport } from './report.js';
import type { LoadContext, Scenario } from './scenario.js';
import { httpScenarios } from './scenarios/http.js';
import { wsScenarios } from './scenarios/ws.js';
import { startLoadServer } from './server.js';
import { keepFresh, openSessions } from './sessions.js';

// Load scenarios against a real server process (docs/benchmarks.md).
//
//   pnpm bench:load [--scenario a,b] [--duration 10] [--connections 20] [--sockets 200]
//                   [--save <label>] [--compare <label>] [--smoke] [--list]

const scenarios: Scenario[] = [...httpScenarios, ...wsScenarios];

const args = process.argv.slice(2);
function flag(name: string): boolean {
  return args.includes(name);
}
function value(name: string): string | undefined {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
}
function positiveInt(name: string, fallback: number): number {
  const raw = value(name);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer, got "${raw}"`);
  return parsed;
}

if (flag('--list')) {
  for (const s of scenarios) console.log(`${s.name.padEnd(24)} ${s.description}`);
  process.exit(0);
}

const smoke = flag('--smoke');
const durationSeconds = positiveInt('--duration', smoke ? 1 : 10);
const connections = positiveInt('--connections', smoke ? 2 : 20);
const sockets = positiveInt('--sockets', smoke ? 6 : 200);
const saveLabel = value('--save');
const compareLabel = value('--compare');

const wanted = value('--scenario')?.split(',');
const unknown = wanted?.filter((name) => !scenarios.some((s) => s.name === name)) ?? [];
if (unknown.length > 0) throw new Error(`unknown scenario(s): ${unknown.join(', ')} (see --list)`);
const selected = wanted ? scenarios.filter((s) => wanted.includes(s.name)) : scenarios;

const baseline = compareLabel ? loadReport(compareLabel) : undefined;
if (compareLabel && !baseline) throw new Error(`no saved load results under "${compareLabel}"; run with --save ${compareLabel} first`);

// Enough history for the reads to have something to compute, small enough that
// seeding stays well under a minute. The smoke pass only needs the shapes.
// Every socket is a different player, as in a real game, so a run with a
// WebSocket scenario logs that many players in.
const players = selected.some((s) => s.kind === 'ws') ? Math.max(connections, sockets) : connections;
const spec: WorldSpec = smoke
  ? { name: 'load', players: Math.max(players, 6), holdingsPerPlayer: 2, extraTradesPerPlayer: 2, restingOrders: 4, snapshots: 3 }
  : { name: 'load', players: Math.max(players, 200), holdingsPerPlayer: 8, extraTradesPerPlayer: 20, restingOrders: 50, snapshots: 300 };

console.log(`Seeding ${spec.players} players and starting the server...`);
const server = await startLoadServer(spec);
let stopping: Promise<void> | undefined;
const stop = () => (stopping ??= server.stop());
process.once('SIGINT', () => void stop().then(() => process.exit(130)));

const report: LoadReport = {
  startedAt: new Date().toISOString(),
  node: process.version,
  platform: `${process.platform} ${process.arch}`,
  durationSeconds,
  connections,
  sockets,
  smoke,
  scenarios: [],
};

try {
  const sessions = await openSessions(server.baseUrl, server.world, players);
  const ctx: LoadContext = { ...server, sessions, smoke, durationSeconds, connections, sockets };
  for (const scenario of selected) {
    await keepFresh(server.baseUrl, server.world, sessions);
    process.stdout.write(`  ${scenario.name} ... `);
    const result = await scenario.run(ctx).catch((err: unknown) => ({
      metrics: {},
      failures: [err instanceof Error ? err.message : String(err)],
    }));
    const died = server.exitCode();
    if (died !== null) result.failures.push(`the server process exited with code ${died} during this scenario`);
    console.log(result.failures.length > 0 ? 'FAILED' : 'ok');
    report.scenarios.push({ name: scenario.name, kind: scenario.kind, ...result });
    // Nothing after a dead server can pass, and its failures would bury the cause.
    if (died !== null) break;
  }
} finally {
  await stop();
}

printReport(report, baseline);
console.log(`\nSaved to ${saveReport(saveLabel ?? 'last', report)}`);
if (report.scenarios.some((s) => s.failures.length > 0)) process.exit(1);
