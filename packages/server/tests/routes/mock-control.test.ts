import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { StockAnalysisResponse } from '@markettrader/shared';
import { createTestApp, registerAdmin } from '../helpers/app.js';
import { registerUser } from '../helpers/users.js';
import { MockStockProvider } from '../helpers/mock-provider.js';
import { MockMarketStatusProvider } from '../helpers/mock-market-status.js';
import { MockProvider, MOCK_PRICE_MAP } from '../../src/providers/mock.js';
import { MockMarketStatus } from '../../src/providers/market-status/mock.js';
import { ScriptedLlmClient, validAnswer } from '../../src/providers/llm/scripted.js';

let seq = 0;
const unique = (prefix: string) => `${prefix}${Date.now()}${++seq}`;

describe('mock control routes (/__e2e)', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app.close();
  });

  async function mockedApp() {
    app = await createTestApp(new MockProvider(), new MockMarketStatus(), {
      llmClient: new ScriptedLlmClient(),
    });
    const admin = await registerAdmin(app, unique('ctl_admin'));
    const auth = { authorization: `Bearer ${admin.token}` };
    const post = (url: string, payload?: Record<string, unknown>) =>
      app.inject({ method: 'POST', url, headers: auth, ...(payload === undefined ? {} : { payload }) });
    const get = (url: string) => app.inject({ method: 'GET', url, headers: auth });
    return { post, get, auth };
  }

  it('POST /__e2e/prices moves the quote the API serves', async () => {
    const { post, get } = await mockedApp();
    expect((await post('/__e2e/prices', { symbol: 'aapl', price: 212.5 })).statusCode).toBe(204);
    expect((await get('/stocks/AAPL')).json()).toMatchObject({ symbol: 'AAPL', price: 212.5 });
  });

  it('POST /__e2e/prices can name the session a price was printed in, until the next reset', async () => {
    const { post, get } = await mockedApp();
    expect((await get('/stocks/AAPL')).json()).not.toHaveProperty('priceSession');

    expect((await post('/__e2e/prices', { symbol: 'AAPL', price: 190, printedIn: 'POST' })).statusCode).toBe(204);
    expect((await get('/stocks/AAPL')).json()).toMatchObject({ price: 190, priceSession: 'POST' });

    await post('/__e2e/reset');
    expect((await get('/stocks/AAPL')).json()).not.toHaveProperty('priceSession');
  });

  it('POST /__e2e/market-state starts the session it sets', async () => {
    const { post, get } = await mockedApp();
    const before = Date.now();
    await post('/__e2e/market-state', { state: 'OVERNIGHT' });

    const status = (await get('/market/status')).json<{ state: string; sessionStart: string }>();

    expect(status.state).toBe('OVERNIGHT');
    expect(Date.parse(status.sessionStart)).toBeGreaterThanOrEqual(before);
  });

  it('POST /__e2e/market-state changes what /market/status reports', async () => {
    const { post, get } = await mockedApp();
    expect((await post('/__e2e/market-state', { state: 'CLOSED' })).statusCode).toBe(204);
    expect((await get('/market/status')).json()).toMatchObject({ state: 'CLOSED', source: 'mock' });
  });

  it('POST /__e2e/llm scripts the next analysis', async () => {
    const { post } = await mockedApp();
    const queued = await post('/__e2e/llm', {
      steps: [{ answer: validAnswer({ verdict: 'SELL', summary: 'Scripted by the harness.' }) }],
    });
    expect(queued.statusCode).toBe(204);
    const res = await post('/stocks/AAPL/analysis');
    expect(res.statusCode).toBe(200);
    expect(res.json<StockAnalysisResponse>()).toMatchObject({
      analysis: { verdict: 'SELL', summary: 'Scripted by the harness.' },
    });
  });

  it('POST /__e2e/llm can script a failure', async () => {
    const { post } = await mockedApp();
    await post('/__e2e/llm', { steps: [{ error: 'REFUSED' }] });
    const res = await post('/stocks/MSFT/analysis');
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
  });

  it('POST /__e2e/reset restores prices, the session and the LLM script', async () => {
    const { post, get } = await mockedApp();
    await post('/__e2e/prices', { symbol: 'AAPL', price: 1 });
    await post('/__e2e/market-state', { state: 'CLOSED' });
    await post('/__e2e/llm', { steps: [{ error: 'UPSTREAM_ERROR' }] });

    expect((await post('/__e2e/reset')).statusCode).toBe(204);

    expect((await get('/stocks/AAPL')).json()).toMatchObject({ price: MOCK_PRICE_MAP.AAPL });
    expect((await get('/market/status')).json()).toMatchObject({ state: 'REGULAR' });
    expect((await post('/stocks/AAPL/analysis')).statusCode).toBe(200);
  });

  it.each([
    ['/__e2e/prices', { symbol: 'AAPL', price: 0 }],
    ['/__e2e/prices', { symbol: '', price: 10 }],
    ['/__e2e/market-state', { state: 'LUNCH' }],
    ['/__e2e/llm', { steps: [] }],
    ['/__e2e/llm', { steps: [{ answer: {}, error: 'TIMEOUT' }] }],
    ['/__e2e/llm', { steps: [{}] }],
  ])('rejects a malformed body on %s', async (url, payload) => {
    const { post } = await mockedApp();
    expect((await post(url, payload)).statusCode).toBe(400);
  });

  it('is admin-only', async () => {
    await mockedApp();
    const player = await registerUser(app, unique('ctl_player'));
    const body = { symbol: 'AAPL', price: 5 };

    const anonymous = await app.inject({ method: 'POST', url: '/__e2e/prices', payload: body });
    expect(anonymous.statusCode).toBe(401);

    const asPlayer = await app.inject({
      method: 'POST',
      url: '/__e2e/prices',
      headers: { authorization: `Bearer ${player.token}` },
      payload: body,
    });
    expect(asPlayer.statusCode).toBe(403);
  });

  it('stays out of the OpenAPI document', async () => {
    await mockedApp();
    const spec = (await app.inject({ method: 'GET', url: '/docs/json' })).json<{ paths: Record<string, unknown> }>();
    expect(Object.keys(spec.paths).filter((path) => path.startsWith('/__e2e'))).toEqual([]);
  });

  it('does not exist on an app with no mock backend', async () => {
    app = await createTestApp(new MockStockProvider(), new MockMarketStatusProvider());
    const admin = await registerAdmin(app, unique('ctl_admin'));
    for (const url of ['/__e2e/prices', '/__e2e/market-state', '/__e2e/llm', '/__e2e/reset']) {
      const res = await app.inject({
        method: 'POST',
        url,
        headers: { authorization: `Bearer ${admin.token}` },
        payload: {},
      });
      expect(res.statusCode, url).toBe(404);
    }
  });

  it('offers only the controls of the backends that are mocks', async () => {
    app = await createTestApp(new MockProvider(), new MockMarketStatusProvider());
    const admin = await registerAdmin(app, unique('ctl_admin'));
    const post = (url: string, payload: Record<string, unknown>) =>
      app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${admin.token}` }, payload });

    expect((await post('/__e2e/prices', { symbol: 'AAPL', price: 5 })).statusCode).toBe(204);
    expect((await post('/__e2e/market-state', { state: 'CLOSED' })).statusCode).toBe(404);
    expect((await post('/__e2e/llm', { steps: [{ error: 'TIMEOUT' }] })).statusCode).toBe(404);
  });
});
