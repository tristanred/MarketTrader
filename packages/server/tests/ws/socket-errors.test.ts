import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Writable } from 'node:stream';
import Fastify, { type FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import type { AddressInfo } from 'net';
import { registerWebsocket } from '../../src/plugins/websocket.js';

const PINO_ERROR = 50;

interface LogLine {
  level: number;
  msg?: string;
}

function waitForOpen(ws: WebSocket, ms = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WS open timeout')), ms);
    ws.once('open', () => { clearTimeout(t); resolve(); });
    ws.once('error', (e) => { clearTimeout(t); reject(e); });
  });
}

function waitForClose(ws: WebSocket, ms = 3000): Promise<number> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WS close timeout')), ms);
    ws.once('close', (code) => { clearTimeout(t); resolve(code); });
    ws.once('error', () => undefined);
  });
}

/**
 * `@fastify/websocket` hands its `errorHandler` two unrelated things: a route
 * handler that failed, and every `error` a socket emits. Its default treats
 * both as a failure — an error-level log and `terminate()` — which destroys the
 * socket under the close frame `ws` has just sent for a peer's bad frame.
 */
describe('the WebSocket plugin error handler', () => {
  let app: FastifyInstance;
  let port: number;
  let lines: LogLine[];

  beforeEach(async () => {
    lines = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(JSON.parse(chunk.toString()) as LogLine);
        done();
      },
    });
    app = Fastify({ logger: { level: 'debug', stream } });
    await registerWebsocket(app);
    app.get('/quiet', { websocket: true }, () => undefined);
    app.get('/broken', { websocket: true }, async () => {
      throw new Error('handler failed');
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    port = (app.server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await app.close();
  });

  it("lets ws answer a peer's oversized frame with 1009, and logs no error for it", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/quiet`);
    await waitForOpen(ws);
    ws.send('x'.repeat(64 * 1024));

    expect(await waitForClose(ws)).toBe(1009);
    expect(lines.filter((line) => line.level >= PINO_ERROR)).toEqual([]);
  });

  it('logs a failed route handler as an error and terminates its socket', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/broken`);

    // 1006: the socket was destroyed, no close frame was sent.
    expect(await waitForClose(ws)).toBe(1006);
    expect(lines.filter((line) => line.level >= PINO_ERROR)).toHaveLength(1);
  });
});
