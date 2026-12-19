import type { World } from '../helpers/seed.js';
import type { Session } from './sessions.js';

/** What every scenario is handed: the server under load and who to act as. */
export interface LoadContext {
  baseUrl: string;
  wsUrl: string;
  world: World;
  /** One logged-in player per HTTP connection. */
  sessions: Session[];
  /** True for the one-second pass that only checks a scenario still works. */
  smoke: boolean;
  durationSeconds: number;
  connections: number;
  /** How many sockets a WebSocket scenario opens. */
  sockets: number;
}

/** What one scenario measured. A scenario with any `failures` fails the run. */
export interface ScenarioResult {
  /** Metric name (with its unit) to value, in the order they should be printed. */
  metrics: Record<string, number>;
  /** Why the numbers cannot be trusted: errors, refusals, frames that never arrived. */
  failures: string[];
}

/** One named load scenario. */
export interface Scenario {
  name: string;
  kind: 'http' | 'ws';
  description: string;
  run(ctx: LoadContext): Promise<ScenarioResult>;
}
