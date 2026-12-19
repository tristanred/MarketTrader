import { describe, it, expect, vi, afterEach } from 'vitest';
import { watchNativeConnections } from '../helpers/native-connections.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the server’s database client (db/index.ts)', () => {
  it('closes every connection it opened, each transaction’s included', async () => {
    const connections = watchNativeConnections();
    const { db, schema, closeDb } = await import('../../src/db/index.js');
    const { runMigrations } = await import('../../src/db/migrate.js');
    await runMigrations();

    for (const key of ['a', 'b', 'c']) {
      await db.transaction(async (tx) => {
        await tx.insert(schema.systemSettings).values({ key, value: '1' });
      });
    }
    await expect(
      db.transaction(async (tx) => {
        await tx.insert(schema.systemSettings).values({ key: 'd', value: '1' });
        throw new Error('roll this back');
      }),
    ).rejects.toThrow('roll this back');
    const keys = (await db.select().from(schema.systemSettings)).map((row) => row.key);
    await closeDb();

    expect(keys.sort()).toEqual(['a', 'b', 'c']);
    // The client's own connection, and one for each of the four transactions.
    expect(connections.opened()).toBe(5);
    expect(connections.leftOpen()).toBe(0);
  });
});
