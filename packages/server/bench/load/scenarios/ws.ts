import { performance } from 'node:perf_hooks';
import WebSocket from 'ws';
import { WS_AUTH_SUBPROTOCOL } from '../../../src/ws/subprotocol.js';
import type { LoadContext, Scenario } from '../scenario.js';

const OPEN_WAVE = 25;
const OPEN_TIMEOUT_MS = 15_000;
// The poller pushes every 5 s; a tick that has not arrived after two periods is lost.
const PRICE_TICK_TIMEOUT_MS = 12_000;
const LEADERBOARD_TIMEOUT_MS = 10_000;
// The announcer sends one leaderboard per game per second and defers the rest.
const PAST_LEADERBOARD_THROTTLE_MS = 1_500;
const SUBSCRIBED_SYMBOLS = 10;

/** One open game socket and when each kind of frame reached it. */
interface GameSocket {
  ws: WebSocket;
  /** Milliseconds from `new WebSocket` to the handshake completing. */
  handshakeMs: number;
  /** Arrival times (`performance.now()`) by event name, since the last `forget`. */
  arrivals: Map<string, number[]>;
  /** Set when the server closed the socket; a scenario with one has failed. */
  closedWith?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(10);
  }
}

function openOne(ctx: LoadContext, index: number): Promise<GameSocket> {
  const session = ctx.sessions[index % ctx.sessions.length];
  if (!session) throw new Error('no session to open a socket for');
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const ws = new WebSocket(`${ctx.wsUrl}/games/${ctx.world.gameId}/live`, [WS_AUTH_SUBPROTOCOL, session.token], {
      handshakeTimeout: OPEN_TIMEOUT_MS,
    });
    const socket: GameSocket = { ws, handshakeMs: 0, arrivals: new Map() };
    ws.on('message', (raw: WebSocket.RawData) => {
      // The clock is read before the parse, so a slow parse is not counted as delivery.
      const at = performance.now();
      const { event } = JSON.parse(raw.toString()) as { event: string };
      const seen = socket.arrivals.get(event);
      if (seen) seen.push(at);
      else socket.arrivals.set(event, [at]);
    });
    ws.once('close', (code) => {
      socket.closedWith = code;
    });
    ws.once('error', reject);
    ws.once('open', () => {
      socket.handshakeMs = performance.now() - started;
      resolve(socket);
    });
  });
}

const count = (socket: GameSocket, event: string) => socket.arrivals.get(event)?.length ?? 0;

function assertAllOpen(sockets: GameSocket[]): void {
  const closed = sockets.filter((s) => s.closedWith !== undefined);
  if (closed.length > 0) {
    throw new Error(`${closed.length} socket(s) were closed by the server (first code ${closed[0]?.closedWith})`);
  }
}

async function everySocketHears(sockets: GameSocket[], event: string, times: number, timeoutMs: number): Promise<void> {
  await until(
    () => sockets.some((s) => s.closedWith !== undefined) || sockets.every((s) => count(s, event) >= times),
    timeoutMs,
    `${event} x${times} on ${sockets.length} sockets (${sockets.filter((s) => count(s, event) >= times).length} have it)`,
  );
  assertAllOpen(sockets);
}

/**
 * Opens `ctx.sockets` game sockets in waves and subscribes each to prices. The
 * handshake completes before the server has decided the credential and it
 * sends nothing on admission, so a socket is known to be admitted only once it
 * hears a price push: this returns after every socket has.
 */
async function openAdmitted(ctx: LoadContext): Promise<{ sockets: GameSocket[]; openedInMs: number; admittedInMs: number }> {
  const started = performance.now();
  const sockets: GameSocket[] = [];
  for (let from = 0; from < ctx.sockets; from += OPEN_WAVE) {
    const wave = Array.from({ length: Math.min(OPEN_WAVE, ctx.sockets - from) }, (_, i) => openOne(ctx, from + i));
    sockets.push(...(await Promise.all(wave)));
  }
  const openedInMs = performance.now() - started;

  const subscribe = JSON.stringify({ event: 'subscribe', data: { symbols: ctx.world.symbols.slice(0, SUBSCRIBED_SYMBOLS) } });
  for (const socket of sockets) socket.ws.send(subscribe);
  await everySocketHears(sockets, 'price_update', 1, PRICE_TICK_TIMEOUT_MS);
  return { sockets, openedInMs, admittedInMs: performance.now() - started };
}

async function closeAll(sockets: GameSocket[]): Promise<void> {
  await Promise.all(
    sockets.map(
      ({ ws }) =>
        new Promise<void>((resolve) => {
          if (ws.readyState === WebSocket.CLOSED) return resolve();
          const giveUp = setTimeout(() => {
            ws.terminate();
            resolve();
          }, 2_000);
          ws.once('close', () => {
            clearTimeout(giveUp);
            resolve();
          });
          ws.close();
        }),
    ),
  );
}

function forget(sockets: GameSocket[]): void {
  for (const socket of sockets) socket.arrivals.clear();
}

const mean = (values: number[]) => values.reduce((sum, v) => sum + v, 0) / (values.length || 1);

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? Number.NaN;
}

const wsConnect: Scenario = {
  name: 'ws-connect',
  kind: 'ws',
  description: 'open the game sockets: handshake time, and time until every one is admitted and hears prices',
  async run(ctx) {
    const { sockets, openedInMs, admittedInMs } = await openAdmitted(ctx);
    try {
      const handshakes = sockets.map((s) => s.handshakeMs);
      return {
        metrics: {
          sockets: sockets.length,
          'handshake p50 ms': percentile(handshakes, 50),
          'handshake p99 ms': percentile(handshakes, 99),
          'all open ms': openedInMs,
          // Includes the wait for the next 5 s price push, so it reads as
          // "under one poller period", not as an admission latency.
          'all hear prices ms': admittedInMs,
        },
        failures: [],
      };
    } finally {
      await closeAll(sockets);
    }
  },
};

const wsPriceFanout: Scenario = {
  name: 'ws-price-fanout',
  kind: 'ws',
  description: 'subscribed sockets across poller ticks: how long one price push takes to reach the last socket',
  async run(ctx) {
    const ticks = ctx.smoke ? 1 : 3;
    const { sockets } = await openAdmitted(ctx);
    try {
      // The first push may have gone out while subscriptions were still being
      // applied, so it is not counted: wait for it to finish, then start clean.
      await sleep(500);
      forget(sockets);
      await everySocketHears(sockets, 'price_update', ticks, ticks * 5_000 + PRICE_TICK_TIMEOUT_MS);

      const spreads: number[] = [];
      const tickStarts: number[] = [];
      for (let tick = 0; tick < ticks; tick++) {
        const at = sockets.map((s) => s.arrivals.get('price_update')?.[tick] ?? Number.NaN);
        tickStarts.push(Math.min(...at));
        spreads.push(Math.max(...at) - Math.min(...at));
      }
      const intervals = tickStarts.slice(1).map((start, i) => start - (tickStarts[i] ?? start));
      const frames = sockets.reduce((sum, s) => sum + count(s, 'price_update'), 0);
      const failures = frames === sockets.length * ticks ? [] : [`expected ${sockets.length * ticks} price frames, got ${frames}`];
      return {
        metrics: {
          sockets: sockets.length,
          ticks,
          frames,
          'spread mean ms': mean(spreads),
          'spread max ms': Math.max(...spreads),
          ...(intervals.length > 0 ? { 'tick interval ms': mean(intervals) } : {}),
        },
        failures,
      };
    } finally {
      await closeAll(sockets);
    }
  },
};

const wsLeaderboardFanout: Scenario = {
  name: 'ws-leaderboard-fanout',
  kind: 'ws',
  description: 'one player trades over HTTP: time from the request to leaderboard_update on the first and the last socket',
  async run(ctx) {
    const rounds = ctx.smoke ? 1 : 5;
    const trader = ctx.sessions[0];
    if (!trader) throw new Error('no session to trade as');
    const { sockets } = await openAdmitted(ctx);
    try {
      const tradeMs: number[] = [];
      const firstMs: number[] = [];
      const lastMs: number[] = [];
      for (let round = 0; round < rounds; round++) {
        // Also lets a refresh deferred by an earlier scenario's trades go out
        // before the first round starts counting.
        await sleep(PAST_LEADERBOARD_THROTTLE_MS);
        forget(sockets);
        const sent = performance.now();
        const response = await fetch(`${ctx.baseUrl}/games/${ctx.world.gameId}/trades`, {
          method: 'POST',
          headers: { authorization: trader.authorization, 'content-type': 'application/json' },
          body: JSON.stringify({ symbol: 'AAPL', direction: 'buy', quantity: 1 }),
        });
        tradeMs.push(performance.now() - sent);
        if (response.status !== 201) throw new Error(`market buy: expected 201, got ${response.status} ${await response.text()}`);

        await everySocketHears(sockets, 'leaderboard_update', 1, LEADERBOARD_TIMEOUT_MS);
        const at = sockets.map((s) => (s.arrivals.get('leaderboard_update')?.[0] ?? Number.NaN) - sent);
        firstMs.push(Math.min(...at));
        lastMs.push(Math.max(...at));
      }
      return {
        metrics: {
          sockets: sockets.length,
          rounds,
          'trade response ms': mean(tradeMs),
          'first socket ms': mean(firstMs),
          'last socket ms': mean(lastMs),
          'last socket max ms': Math.max(...lastMs),
        },
        failures: [],
      };
    } finally {
      await closeAll(sockets);
    }
  },
};

/** The WebSocket scenarios, each on sockets of its own. */
export const wsScenarios: Scenario[] = [wsConnect, wsPriceFanout, wsLeaderboardFanout];
