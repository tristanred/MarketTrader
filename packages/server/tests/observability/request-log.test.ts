import { describe, it, expect, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import type { AddressInfo } from 'node:net';
import { buildApp } from '../../src/app.js';
import {
  createRequestLogController,
  withRequestLogSerializers,
} from '../../src/observability/request-log.js';
import { registerWebsocket } from '../../src/plugins/websocket.js';
import { WS_AUTH_SUBPROTOCOL } from '../../src/ws/subprotocol.js';
import { createTestDb } from '../helpers/app.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import { MockMarketStatusProvider } from '../helpers/mock-market-status.js';

interface LogRecord {
  msg: string;
  level: number;
  reqId?: string;
  req?: Record<string, unknown>;
  res?: Record<string, unknown>;
  responseTime?: number;
  err?: Record<string, unknown>;
}

/** A logger destination that keeps every line pino writes. */
class Capture {
  readonly lines: string[] = [];
  write = (line: string): void => {
    this.lines.push(line);
  };

  records(): LogRecord[] {
    return this.lines.map((line) => JSON.parse(line) as LogRecord);
  }

  /** Records about a request, leaving out what `listen()` and plugins log. */
  requestRecords(): LogRecord[] {
    return this.records().filter((r) => r.reqId !== undefined);
  }
}

const ACCOUNT = { id: 'user-3f9a2c1e-77', createdAt: '2026-01-01T00:00:00.000Z', isAdmin: false };

let apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.map((app) => app.close()));
  apps = [];
});

async function bareApp(capture: Capture, verbose = false): Promise<FastifyInstance> {
  const app = Fastify({
    logger: withRequestLogSerializers({ level: 'info', stream: capture }),
    logController: createRequestLogController(verbose),
  });
  apps.push(app);
  await registerWebsocket(app);
  app.get('/watchlists/:id', async () => ({ ok: true }));
  app.get(
    '/me',
    {
      onRequest: async (request) => {
        request.account = ACCOUNT;
      },
    },
    async () => ({ ok: true }),
  );
  app.get('/boom', async (_request, reply) => reply.code(500).send({ error: 'Internal Server Error' }));
  app.get('/live', { websocket: true }, () => {});
  return app;
}

describe('RequestLogController', () => {
  it('writes one record per request, carrying the request and the response', async () => {
    const capture = new Capture();
    const app = await bareApp(capture);

    const response = await app.inject({ method: 'GET', url: '/watchlists/42?full=1' });

    expect(response.statusCode).toBe(200);
    const records = capture.requestRecords();
    expect(records).toHaveLength(1);
    const [record] = records;
    expect(record?.msg).toBe('request completed');
    expect(record?.req).toMatchObject({
      method: 'GET',
      url: '/watchlists/42?full=1',
      route: '/watchlists/:id',
    });
    expect(record?.res).toEqual({
      statusCode: 200,
      contentLength: Number(response.headers['content-length']),
    });
    expect(record?.responseTime).toEqual(expect.any(Number));
  });

  it('names the user once the request is authenticated, and not before', async () => {
    const capture = new Capture();
    const app = await bareApp(capture);

    await app.inject({ method: 'GET', url: '/watchlists/42' });
    await app.inject({ method: 'GET', url: '/me' });

    const [anonymous, authenticated] = capture.requestRecords();
    expect(anonymous?.req).not.toHaveProperty('userId');
    expect(authenticated?.req).toMatchObject({ userId: ACCOUNT.id });
  });

  it('never logs a request header', async () => {
    const capture = new Capture();
    const app = await bareApp(capture);

    await app.inject({
      method: 'GET',
      url: '/me',
      headers: { authorization: 'Bearer header-secret', cookie: 'refresh=cookie-secret' },
    });

    expect(capture.lines.join('')).not.toContain('secret');
  });

  it('logs an unmatched route as one record with no route pattern', async () => {
    const capture = new Capture();
    const app = await bareApp(capture);

    const response = await app.inject({ method: 'GET', url: '/nope' });

    expect(response.statusCode).toBe(404);
    const records = capture.requestRecords();
    expect(records).toHaveLength(1);
    expect(records[0]?.msg).toBe('request completed');
    expect(records[0]?.res).toMatchObject({ statusCode: 404 });
    expect(records[0]?.req).not.toHaveProperty('route');
  });

  it('keeps a 5xx at info: the error handler logs the error itself', async () => {
    const capture = new Capture();
    const app = await bareApp(capture);

    await app.inject({ method: 'GET', url: '/boom' });

    const records = capture.requestRecords();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ level: 30, res: { statusCode: 500 } });
  });

  it('logs a websocket upgrade once, without the token it carries', async () => {
    const capture = new Capture();
    const app = await bareApp(capture);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;

    const socket = new WebSocket(`ws://127.0.0.1:${port}/live`, [WS_AUTH_SUBPROTOCOL, 'token-secret']);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    socket.close();
    await closed;

    const records = capture.requestRecords();
    expect(records.map((r) => r.msg)).toEqual(['websocket upgrade']);
    expect(records[0]?.req).toMatchObject({ method: 'GET', url: '/live', route: '/live' });
    expect(records[0]).not.toHaveProperty('res');
    expect(capture.lines.join('')).not.toContain('token-secret');
  });

  it('logs nothing for a request its disable check excludes', async () => {
    const capture = new Capture();
    const app = Fastify({
      logger: withRequestLogSerializers({ level: 'info', stream: capture }),
      logController: createRequestLogController(false, { disableRequestLogging: true }),
    });
    apps.push(app);
    app.get('/quiet', async () => ({ ok: true }));

    await app.inject({ method: 'GET', url: '/quiet' });

    expect(capture.requestRecords()).toEqual([]);
  });
});

describe('createRequestLogController(verbose)', () => {
  it("writes Fastify's two records per request", async () => {
    const capture = new Capture();
    const app = await bareApp(capture, true);

    await app.inject({ method: 'GET', url: '/watchlists/42' });

    expect(capture.requestRecords().map((r) => r.msg)).toEqual(['incoming request', 'request completed']);
  });
});

describe('withRequestLogSerializers', () => {
  it('leaves a disabled logger disabled', () => {
    expect(withRequestLogSerializers(false)).toBe(false);
  });

  it("keeps the caller's own serializers", () => {
    const mine = (): string => 'mine';
    const options = withRequestLogSerializers({ level: 'info', serializers: { game: mine } });
    expect(options).toMatchObject({ level: 'info', serializers: { game: mine } });
    expect(options).toHaveProperty('serializers.req');
    expect(options).toHaveProperty('serializers.res');
  });
});

describe('buildApp', () => {
  it('logs one enriched record per request', async () => {
    const capture = new Capture();
    const app = await buildApp({
      logger: { level: 'info', stream: capture },
      db: await createTestDb(),
      provider: new MockStockProvider(),
      marketStatusProvider: new MockMarketStatusProvider(),
      disableBackgroundWork: true,
      disableRateLimit: true,
      llmClient: null,
    });
    apps.push(app);

    await app.inject({ method: 'GET', url: '/health' });

    const records = capture.requestRecords();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      msg: 'request completed',
      req: { method: 'GET', url: '/health', route: '/health' },
      res: { statusCode: 200 },
    });
  });
});
