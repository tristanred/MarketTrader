import { describe, it, beforeAll, afterAll, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createTestAppWithDb, registerAdmin } from '../helpers/app.js';
import { schema } from '../../src/db/index.js';
import type { Db } from '../../src/db/index.js';

describe('PATCH /admin/stocks/:symbol/price', () => {
  let app: FastifyInstance;
  let db: Db;
  let adminToken: string;

  beforeAll(async () => {
    ({ app, db } = await createTestAppWithDb());
    adminToken = (await registerAdmin(app, 'admin-price')).token;
  });

  afterAll(async () => {
    await app.close();
  });

  it('drops the print time and session of the quote it overwrites', async () => {
    await db.delete(schema.stockPriceCache).where(eq(schema.stockPriceCache.symbol, 'OVRD'));
    await db.insert(schema.stockPriceCache).values({
      symbol: 'OVRD',
      price: 355,
      change: 0,
      changePercent: 0,
      priceAt: '2026-12-08T23:30:00.000Z',
      priceSession: 'POST',
      fetchedAt: new Date().toISOString(),
    });

    const res = await app.inject({
      method: 'PATCH',
      url: '/admin/stocks/OVRD/price',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { price: 10 },
    });

    expect(res.statusCode).toBe(204);
    const [row] = await db
      .select()
      .from(schema.stockPriceCache)
      .where(eq(schema.stockPriceCache.symbol, 'OVRD'));
    expect(Number(row?.price)).toBe(10);
    expect(row?.priceAt).toBeNull();
    expect(row?.priceSession).toBeNull();
  });
});
