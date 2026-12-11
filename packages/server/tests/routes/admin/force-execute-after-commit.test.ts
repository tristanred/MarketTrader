import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { buildApp } from '../../../src/app.js';
import { createTestDb, registerAdmin } from '../../helpers/app.js';
import { MockStockProvider } from '../../helpers/mock-provider.js';
import { schema } from '../../../src/db/index.js';

vi.mock('../../../src/services/admin-audit.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/services/admin-audit.js')>();
  return {
    ...actual,
    recordAdminAction: vi.fn(async (...args: Parameters<typeof actual.recordAdminAction>) => {
      if (args[1].action === 'trade.force_execute') throw new Error('audit write failed');
      return actual.recordAdminAction(...args);
    }),
  };
});

/**
 * The fill commits in its own transaction before the audit row is written, so
 * a failure after it must not be reported as a failed fill: the order has
 * filled, and an admin told otherwise would force-execute it again.
 */
describe('POST /admin/trades/:id/force-execute — failure after the fill committed', () => {
  let app: FastifyInstance;
  let db: Awaited<ReturnType<typeof createTestDb>>;
  const logged: Array<{ level: number; msg: string }> = [];

  beforeAll(async () => {
    const provider = new MockStockProvider();
    provider.setQuote('AAPL', { price: 150 });
    db = await createTestDb();
    app = await buildApp({
      db,
      provider,
      logger: { level: 'error', stream: { write: (line: string) => void logged.push(JSON.parse(line)) } },
      disablePoller: true,
      disableRateLimit: true,
      limits: { disabled: true },
      leaderboardThrottleMs: 0,
      llmClient: null,
      analytics: null,
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('answers 200 with the executed trade and logs the audit failure at error', async () => {
    const { token } = await registerAdmin(app, `fe-admin-${Math.random().toString(36).slice(2)}`);
    const headers = { Authorization: `Bearer ${token}` };
    const game = await app.inject({
      method: 'POST',
      url: '/games',
      headers,
      payload: {
        name: 'fe',
        startDate: '2020-01-01T00:00:00.000Z',
        endDate: '2099-01-01T00:00:00.000Z',
        startingBalance: 10000,
        allowLimitOrders: true,
      },
    });
    const gameId = game.json<{ id: string }>().id;
    const placed = await app.inject({
      method: 'POST',
      url: `/games/${gameId}/trades`,
      headers,
      payload: { symbol: 'AAPL', direction: 'buy', quantity: 1, orderType: 'limit', limitPrice: 1 },
    });
    const tradeId = placed.json<{ orders: Array<{ id: string }> }>().orders[0]!.id;

    const res = await app.inject({
      method: 'POST',
      url: `/admin/trades/${tradeId}/force-execute`,
      headers,
      payload: {},
    });

    const [row] = await db.select().from(schema.trades).where(eq(schema.trades.id, tradeId));
    expect(row?.status).toBe('executed');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<{ id: string }>().id).toBe(tradeId);
    expect(logged.some((l) => l.level >= 50 && /audit/i.test(l.msg))).toBe(true);
  });
});
