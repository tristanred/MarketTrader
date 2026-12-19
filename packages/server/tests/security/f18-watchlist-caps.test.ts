import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Client } from '@libsql/client';
import { eq } from 'drizzle-orm';
import type { Watchlist } from '@markettrader/shared';
import { createTestAppWithDb } from '../helpers/app.js';
import { RuntimeConfig } from '../../src/config/runtime-config.js';
import { schema } from '../../src/db/index.js';

type Db = Awaited<ReturnType<typeof createTestAppWithDb>>['db'];

async function registerUser(app: FastifyInstance, username: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { username, password: 'password123' },
  });
  return res.json<{ token: string }>().token;
}

function addItem(app: FastifyInstance, token: string, listId: string, symbol: string) {
  return app.inject({
    method: 'POST',
    url: `/watchlists/${listId}/items`,
    headers: { Authorization: `Bearer ${token}` },
    payload: { symbol },
  });
}

describe('F18 — watchlist growth is bounded', () => {
  let app: FastifyInstance;
  let config: RuntimeConfig;
  let token: string;

  beforeAll(async () => {
    ({ app, config } = await createTestAppWithDb(undefined, undefined, {
      limits: { disabled: false },
      runtimeConfig: RuntimeConfig.fromEnvironment({ LIMITS_PROBATION_PERCENT: 100 }),
    }));
    token = await registerUser(app, 'f18-capped');
  });
  afterAll(() => app.close());

  it('rejects a symbol past WATCHLIST_MAX_ITEMS with an explanatory 409', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/watchlists',
      headers: { Authorization: `Bearer ${token}` },
      payload: { name: 'ItemCap' },
    });
    const list = created.json<Watchlist>();

    for (let i = 0; i < config.get('WATCHLIST_MAX_ITEMS'); i += 1) {
      const res = await addItem(app, token, list.id, `SYM${i}`);
      expect(res.statusCode).toBe(200);
    }

    const overflow = await addItem(app, token, list.id, 'ONEMORE');
    expect(overflow.statusCode).toBe(409);
    expect(overflow.json<{ code: string; limit: string }>()).toMatchObject({
      code: 'LIMIT_EXCEEDED',
      limit: 'watchlistItems',
    });
    expect(overflow.json<{ error: string }>().error).toContain(String(config.get('WATCHLIST_MAX_ITEMS')));

    // A full list must stay usable: re-adding an existing symbol is still the
    // documented idempotent no-op, not a rejection.
    const repeat = await addItem(app, token, list.id, 'SYM0');
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json<Watchlist>().symbols.length).toBe(config.get('WATCHLIST_MAX_ITEMS'));
  });

  it('rejects a watchlist past WATCHLIST_MAX_PER_USER but still serves existing names', async () => {
    const listToken = await registerUser(app, 'f18-list-capped');

    for (let i = 0; i < config.get('WATCHLIST_MAX_PER_USER'); i += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/watchlists',
        headers: { Authorization: `Bearer ${listToken}` },
        payload: { name: `List ${i}` },
      });
      expect(res.statusCode).toBe(201);
    }

    const overflow = await app.inject({
      method: 'POST',
      url: '/watchlists',
      headers: { Authorization: `Bearer ${listToken}` },
      payload: { name: 'One Too Many' },
    });
    expect(overflow.statusCode).toBe(409);
    expect(overflow.json<{ code: string; limit: string }>()).toMatchObject({
      code: 'LIMIT_EXCEEDED',
      limit: 'watchlists',
    });
    expect(overflow.json<{ error: string }>().error).toContain(
      String(config.get('WATCHLIST_MAX_PER_USER')),
    );

    // The idempotent-by-name lookup must keep working at the cap.
    const existing = await app.inject({
      method: 'POST',
      url: '/watchlists',
      headers: { Authorization: `Bearer ${listToken}` },
      payload: { name: 'List 0' },
    });
    expect(existing.statusCode).toBe(200);
    expect(existing.json<Watchlist>().name).toBe('List 0');
  });
});

/**
 * Makes every statement yield a macrotask before it runs, as a networked driver
 * (Postgres) does. The local SQLite driver answers synchronously, so without this
 * one request runs from count to insert before the next one starts and no race
 * can show.
 */
function withDriverLatency(db: Db): () => void {
  const client = (db as Db & { $client: Client }).$client;
  const execute = client.execute.bind(client);
  const spy = vi.spyOn(client, 'execute').mockImplementation(async (...args: Parameters<Client['execute']>) => {
    await new Promise((resolve) => setImmediate(resolve));
    return execute(...args);
  });
  return () => spy.mockRestore();
}

// The caps bound the price poller's per-tick symbol set, so parallel writes must
// not slip past them: exactly `cap` succeed, every other one is a 409, none is a 500.
describe('F18 — watchlist caps hold against parallel writes', () => {
  const CAP = 3;
  const PARALLEL = 10;
  let app: FastifyInstance;
  let db: Db;

  beforeAll(async () => {
    ({ app, db } = await createTestAppWithDb(undefined, undefined, {
      limits: { disabled: false },
      runtimeConfig: RuntimeConfig.fromEnvironment({
        LIMITS_PROBATION_PERCENT: 100,
        WATCHLIST_MAX_ITEMS: CAP,
        WATCHLIST_MAX_PER_USER: CAP,
      }),
    }));
  });
  afterAll(() => app.close());

  function expectCapHeld(results: { statusCode: number; body: string }[], limit: string): void {
    const ok = results.filter((r) => r.statusCode < 300);
    const refused = results.filter((r) => r.statusCode === 409);
    expect(results.map((r) => r.statusCode).filter((s) => s >= 500)).toEqual([]);
    expect(ok).toHaveLength(CAP);
    expect(refused).toHaveLength(PARALLEL - CAP);
    for (const r of refused) {
      expect(JSON.parse(r.body)).toMatchObject({ code: 'LIMIT_EXCEEDED', limit });
    }
  }

  it('admits exactly WATCHLIST_MAX_ITEMS symbols added at once', async () => {
    const token = await registerUser(app, 'f18-race-items');
    const created = await app.inject({
      method: 'POST',
      url: '/watchlists',
      headers: { Authorization: `Bearer ${token}` },
      payload: { name: 'Race' },
    });
    const list = created.json<Watchlist>();

    const restore = withDriverLatency(db);
    const results = await Promise.all(
      Array.from({ length: PARALLEL }, (_, i) => addItem(app, token, list.id, `RACE${i}`)),
    ).finally(restore);

    expectCapHeld(results, 'watchlistItems');
    const rows = await db
      .select({ symbol: schema.watchlistItems.symbol })
      .from(schema.watchlistItems)
      .where(eq(schema.watchlistItems.watchlistId, list.id));
    expect(rows).toHaveLength(CAP);
  });

  it('admits exactly WATCHLIST_MAX_PER_USER lists created at once', async () => {
    const token = await registerUser(app, 'f18-race-lists');
    const restore = withDriverLatency(db);
    const results = await Promise.all(
      Array.from({ length: PARALLEL }, (_, i) =>
        app.inject({
          method: 'POST',
          url: '/watchlists',
          headers: { Authorization: `Bearer ${token}` },
          payload: { name: `Race ${i}` },
        }),
      ),
    ).finally(restore);

    expectCapHeld(results, 'watchlists');
    const listed = await app.inject({
      method: 'GET',
      url: '/watchlists',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(listed.json<Watchlist[]>()).toHaveLength(CAP);
  });
});
