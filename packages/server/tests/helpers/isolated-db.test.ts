import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRequire } from 'module';
import { eq } from 'drizzle-orm';
import { createIsolatedTestDb } from './isolated-db.js';
import { systemSettings } from '../../src/db/schema.sqlite.js';

interface NativeConnectionClass {
  prototype: { prepare(sql: string): unknown; exec(sql: string): unknown; close(): void };
}

// The native connection class under `@libsql/client`. It is that package's dependency, not
// this one's, so it is resolved from there; both then share the one loaded module.
const requireFromHere = createRequire(import.meta.url);
const NativeConnection = createRequire(requireFromHere.resolve('@libsql/client'))('libsql') as NativeConnectionClass;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createIsolatedTestDb', () => {
  // A connection left for the garbage collector to close is what crashes the Windows test
  // worker (an access violation in the native library, at random) and keeps its file locked.
  it('closes every connection it opened, each transaction’s included', async () => {
    const prepare = vi.spyOn(NativeConnection.prototype, 'prepare');
    const exec = vi.spyOn(NativeConnection.prototype, 'exec');
    const close = vi.spyOn(NativeConnection.prototype, 'close');

    const { db, dispose } = await createIsolatedTestDb();
    for (const key of ['a', 'b', 'c']) {
      await db.transaction(async (tx) => {
        await tx.insert(systemSettings).values({ key, value: '1' });
      });
    }
    await expect(
      db.transaction(async (tx) => {
        await tx.insert(systemSettings).values({ key: 'd', value: '1' });
        throw new Error('roll this back');
      }),
    ).rejects.toThrow('roll this back');
    await db.select().from(systemSettings);
    await dispose();

    const opened = new Set<unknown>([...prepare.mock.contexts, ...exec.mock.contexts]);
    const closed = new Set<unknown>(close.mock.contexts);
    // The client's own connection, and one for each of the four transactions.
    expect(opened.size).toBe(5);
    expect([...opened].filter((connection) => !closed.has(connection))).toHaveLength(0);
  });

  it('a transaction commits what it wrote, and one that throws writes nothing', async () => {
    const { db, dispose } = await createIsolatedTestDb();
    try {
      await db.transaction(async (tx) => {
        await tx.insert(systemSettings).values({ key: 'kept', value: '1' });
      });
      await expect(
        db.transaction(async (tx) => {
          await tx.insert(systemSettings).values({ key: 'dropped', value: '1' });
          throw new Error('roll this back');
        }),
      ).rejects.toThrow('roll this back');

      const kept = await db.select().from(systemSettings).where(eq(systemSettings.key, 'kept'));
      const dropped = await db.select().from(systemSettings).where(eq(systemSettings.key, 'dropped'));
      expect(kept).toHaveLength(1);
      expect(dropped).toHaveLength(0);
    } finally {
      await dispose();
    }
  });

  it('a nested transaction that throws undoes only its own writes', async () => {
    const { db, dispose } = await createIsolatedTestDb();
    try {
      await db.transaction(async (tx) => {
        await tx.insert(systemSettings).values({ key: 'outer', value: '1' });
        await expect(
          tx.transaction(async (inner) => {
            await inner.insert(systemSettings).values({ key: 'inner', value: '1' });
            throw new Error('roll the savepoint back');
          }),
        ).rejects.toThrow('roll the savepoint back');
      });

      const keys = (await db.select({ key: systemSettings.key }).from(systemSettings)).map((row) => row.key);
      expect(keys).toContain('outer');
      expect(keys).not.toContain('inner');
    } finally {
      await dispose();
    }
  });

  it('a later transaction sees what an earlier one committed', async () => {
    const { db, dispose } = await createIsolatedTestDb();
    try {
      await db.transaction(async (tx) => {
        await tx.insert(systemSettings).values({ key: 'first', value: '1' });
      });
      const seen = await db.transaction(async (tx) =>
        tx.select().from(systemSettings).where(eq(systemSettings.key, 'first')),
      );
      expect(seen).toHaveLength(1);
    } finally {
      await dispose();
    }
  });
});
