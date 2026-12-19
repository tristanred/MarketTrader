import { describe, it, expect, vi, afterEach } from 'vitest';
import { spawn } from 'child_process';
import { once } from 'events';
import { writeFileSync } from 'fs';
import { rm } from 'fs/promises';
import { fileURLToPath } from 'url';
import { createClient, type Client } from '@libsql/client';
import { createSqliteClient, type SqliteClientOptions } from '../../src/db/sqlite-client.js';
import { createTestDatabaseFile } from '../helpers/isolated-db.js';
import { watchNativeConnections } from '../helpers/native-connections.js';

const HOLD_WRITE_LOCK = fileURLToPath(new URL('./fixtures/hold-write-lock.mjs', import.meta.url));
// Long enough that a wait for it is unmistakable: a contended statement that returns well
// inside this never waited.
const LONG_TIMEOUT_MS = 3000;
const AT_ONCE_MS = 1000;

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A WAL database file with a `parent` table and a `child` table that references it. */
async function createDatabase(): Promise<string> {
  const { file, remove } = await createTestDatabaseFile();
  cleanups.push(remove);
  const url = `file:${file}`;
  const setup = createClient({ url });
  await setup.execute('PRAGMA journal_mode = WAL');
  await setup.execute('CREATE TABLE parent (k TEXT PRIMARY KEY)');
  await setup.execute('CREATE TABLE child (k TEXT NOT NULL REFERENCES parent (k))');
  setup.close();
  return url;
}

async function openClient(url: string, options?: SqliteClientOptions): Promise<Client> {
  const client = await createSqliteClient(url, options);
  cleanups.push(() => client.close());
  return client;
}

async function pragma(on: Pick<Client, 'execute'>, name: string): Promise<unknown> {
  return (await on.execute(`PRAGMA ${name}`)).rows[0]?.[0];
}

async function parents(on: Pick<Client, 'execute'>): Promise<unknown[]> {
  return (await on.execute('SELECT k FROM parent ORDER BY k')).rows.map((row) => row[0]);
}

async function elapsedMs(work: () => Promise<unknown>): Promise<number> {
  const start = performance.now();
  await work();
  return performance.now() - start;
}

/**
 * Starts another process that holds the write lock. It keeps the lock until `release()` and
 * for `heldAfterReleaseMs` after it.
 */
async function lockFromAnotherProcess(
  url: string,
  heldAfterReleaseMs: number,
): Promise<{ release: () => void; released: Promise<unknown> }> {
  const { file: releaseFile } = await createTestDatabaseFile();
  const child = spawn(process.execPath, [HOLD_WRITE_LOCK, url, releaseFile, String(heldAfterReleaseMs)], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const released = once(child, 'exit');
  cleanups.push(async () => {
    child.kill();
    await released;
    await rm(releaseFile, { force: true });
  });
  await Promise.race([
    once(child.stdout, 'data'),
    released.then(() => Promise.reject(new Error('the lock holder exited before it took the lock'))),
  ]);
  return { release: () => writeFileSync(releaseFile, ''), released };
}

describe('createSqliteClient', () => {
  describe('connections', () => {
    it('closes its own connection and each transaction’s', async () => {
      const url = await createDatabase();
      const connections = watchNativeConnections();
      const client = await createSqliteClient(url);

      const committed = await client.transaction();
      await committed.execute("INSERT INTO parent VALUES ('committed')");
      await committed.commit();
      const rolledBack = await client.transaction();
      await rolledBack.execute("INSERT INTO parent VALUES ('rolled back')");
      await rolledBack.rollback();
      const closed = await client.transaction();
      await closed.execute("INSERT INTO parent VALUES ('closed')");
      closed.close();
      const seen = await parents(client);
      client.close();

      expect(seen).toEqual(['committed']);
      expect(connections.opened()).toBe(4);
      expect(connections.leftOpen()).toBe(0);
    });

    it('close() rolls back and closes a transaction that is still open', async () => {
      const url = await createDatabase();
      const connections = watchNativeConnections();
      const client = await createSqliteClient(url);
      const open = await client.transaction();
      await open.execute("INSERT INTO parent VALUES ('never committed')");

      client.close();

      expect(connections.leftOpen()).toBe(0);
      expect(open.closed).toBe(true);
      await expect(open.execute('SELECT 1')).rejects.toMatchObject({ code: 'TRANSACTION_CLOSED' });
      await expect(client.transaction()).rejects.toMatchObject({ code: 'CLIENT_CLOSED' });
      await expect(client.execute('SELECT 1')).rejects.toMatchObject({ code: 'CLIENT_CLOSED' });
      // The write lock went with it: another connection can write straight away.
      const other = await openClient(url);
      await other.execute("INSERT INTO parent VALUES ('after close')");
      expect(await parents(other)).toEqual(['after close']);
    });

    it('closes the connection of a transaction that could not begin', async () => {
      const url = await createDatabase();
      const connections = watchNativeConnections();
      const client = await createSqliteClient(url);
      const holder = await client.transaction();

      await expect(client.transaction()).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
      await holder.commit();
      client.close();

      expect(connections.opened()).toBe(3);
      expect(connections.leftOpen()).toBe(0);
    });

    it('refuses a private in-memory database, which a transaction could not open', async () => {
      await expect(createSqliteClient(':memory:')).rejects.toThrow(RangeError);
      await expect(createSqliteClient('file::memory:')).rejects.toThrow(RangeError);
    });

    it('does not repeat the URL in that refusal, since DATABASE_URL can carry a password', async () => {
      const url = 'file::memory:?authToken=not-for-the-logs';

      const refusal: unknown = await createSqliteClient(url).catch((err: unknown) => err);

      expect(refusal).toBeInstanceOf(RangeError);
      expect(String(refusal)).not.toContain('not-for-the-logs');
    });
  });

  describe('foreign keys', () => {
    it('are enforced on the client’s own connection and inside a transaction', async () => {
      const client = await openClient(await createDatabase());

      expect(await pragma(client, 'foreign_keys')).toBe(1);
      await expect(client.execute("INSERT INTO child VALUES ('orphan')")).rejects.toMatchObject({
        code: 'SQLITE_CONSTRAINT_FOREIGNKEY',
      });

      const tx = await client.transaction();
      expect(await pragma(tx, 'foreign_keys')).toBe(1);
      await expect(tx.execute("INSERT INTO child VALUES ('orphan')")).rejects.toMatchObject({
        code: 'SQLITE_CONSTRAINT_FOREIGNKEY',
      });
      await tx.rollback();
    });
  });

  describe('a lock held inside this process', () => {
    it('is never waited for: a second transaction fails at once', async () => {
      const client = await openClient(await createDatabase(), { busyTimeoutMs: LONG_TIMEOUT_MS });
      const holder = await client.transaction();

      const took = await elapsedMs(() =>
        expect(client.transaction()).rejects.toMatchObject({ code: 'SQLITE_BUSY' }),
      );
      await holder.commit();

      expect(took).toBeLessThan(AT_ONCE_MS);
    });

    it('is never waited for: a write outside the transaction fails at once', async () => {
      const client = await openClient(await createDatabase(), { busyTimeoutMs: LONG_TIMEOUT_MS });
      // Before any transaction the client's own connection is set to wait.
      expect(await pragma(client, 'busy_timeout')).toBe(LONG_TIMEOUT_MS);
      const holder = await client.transaction();

      const took = await elapsedMs(() =>
        expect(client.execute("INSERT INTO parent VALUES ('outside')")).rejects.toMatchObject({
          code: 'SQLITE_BUSY',
        }),
      );
      await holder.commit();

      expect(took).toBeLessThan(AT_ONCE_MS);
    });

    it('is never waited for by two transactions begun in the same tick', async () => {
      const client = await openClient(await createDatabase(), { busyTimeoutMs: LONG_TIMEOUT_MS });

      let outcomes: PromiseSettledResult<Awaited<ReturnType<Client['transaction']>>>[] = [];
      const took = await elapsedMs(async () => {
        outcomes = await Promise.allSettled([client.transaction(), client.transaction()]);
      });

      expect(took).toBeLessThan(AT_ONCE_MS);
      expect(outcomes.map((outcome) => outcome.status)).toEqual(['fulfilled', 'rejected']);
      expect(outcomes[1]).toMatchObject({ reason: { code: 'SQLITE_BUSY' } });
      if (outcomes[0]?.status === 'fulfilled') await outcomes[0].value.commit();
    });

    it('leaves no timeout on a transaction once it has begun, or on the client while one is open', async () => {
      const client = await openClient(await createDatabase(), { busyTimeoutMs: LONG_TIMEOUT_MS });

      const tx = await client.transaction();
      expect(await pragma(tx, 'busy_timeout')).toBe(0);
      expect(await pragma(client, 'busy_timeout')).toBe(0);
      await tx.commit();

      expect(await pragma(client, 'busy_timeout')).toBe(LONG_TIMEOUT_MS);
    });
  });

  describe('a lock held by another process', () => {
    const HELD_AFTER_RELEASE_MS = 200;

    it('is waited for by a transaction', async () => {
      const url = await createDatabase();
      const client = await openClient(url, { busyTimeoutMs: 10_000 });
      const lock = await lockFromAnotherProcess(url, HELD_AFTER_RELEASE_MS);

      const start = performance.now();
      lock.release();
      const tx = await client.transaction();
      const waited = performance.now() - start;
      await tx.execute("INSERT INTO parent VALUES ('after the wait')");
      await tx.commit();

      // The other process kept the lock for this long after `release()`, so nothing shorter
      // can have taken it.
      expect(waited).toBeGreaterThanOrEqual(HELD_AFTER_RELEASE_MS - 20);
      expect(await parents(client)).toEqual(['after the wait']);
    });

    it('is waited for by a write on the client’s own connection', async () => {
      const url = await createDatabase();
      const client = await openClient(url, { busyTimeoutMs: 10_000 });
      const lock = await lockFromAnotherProcess(url, HELD_AFTER_RELEASE_MS);

      const start = performance.now();
      lock.release();
      await client.execute("INSERT INTO parent VALUES ('after the wait')");
      const waited = performance.now() - start;

      expect(waited).toBeGreaterThanOrEqual(HELD_AFTER_RELEASE_MS - 20);
      expect(await parents(client)).toEqual(['after the wait']);
    });

    it('fails at once when the client has no busy timeout', async () => {
      const url = await createDatabase();
      const client = await openClient(url);
      const lock = await lockFromAnotherProcess(url, 0);

      await expect(client.transaction()).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
      await expect(client.execute("INSERT INTO parent VALUES ('refused')")).rejects.toMatchObject({
        code: 'SQLITE_BUSY',
      });

      lock.release();
      await lock.released;
      await client.execute("INSERT INTO parent VALUES ('once it is free')");
      expect(await parents(client)).toEqual(['once it is free']);
    });
  });

  // A statement that fails with SQLITE_BUSY stays active on its connection until it is garbage
  // collected, because libsql does not reset it. Until then the connection cannot end a
  // transaction: its reads stay on one snapshot, and a write on it is reported as done but is
  // never committed, holds the write lock, and is dropped when the statement is collected.
  describe('after SQLITE_BUSY on the client’s own connection', () => {
    async function refuseOneWrite(client: Client): Promise<void> {
      const holder = await client.transaction();
      await holder.execute("INSERT INTO parent VALUES ('in the transaction')");
      await expect(client.execute("INSERT INTO parent VALUES ('refused')")).rejects.toMatchObject({
        code: 'SQLITE_BUSY',
      });
      await holder.commit();
    }

    it('a later write is committed and leaves the write lock free', async () => {
      const url = await createDatabase();
      const client = await openClient(url);
      await refuseOneWrite(client);

      await client.execute("INSERT INTO parent VALUES ('written after')");

      const other = createClient({ url });
      cleanups.push(() => other.close());
      expect(await parents(other)).toEqual(['in the transaction', 'written after']);
      await other.execute("INSERT INTO parent VALUES ('by another connection')");
      const tx = await client.transaction();
      await tx.commit();
    });

    it('later reads see what was committed since', async () => {
      const url = await createDatabase();
      const client = await openClient(url);
      await refuseOneWrite(client);

      const seen = [await parents(client)];
      const later = await client.transaction();
      await later.execute("INSERT INTO parent VALUES ('later')");
      await later.commit();
      seen.push(await parents(client));

      expect(seen).toEqual([['in the transaction'], ['in the transaction', 'later']]);
    });

    it('the connection that replaces it enforces foreign keys, and both are closed', async () => {
      const url = await createDatabase();
      const connections = watchNativeConnections();
      const client = await createSqliteClient(url);
      await refuseOneWrite(client);

      expect(await pragma(client, 'foreign_keys')).toBe(1);
      client.close();

      // Its first connection, the one that replaced it, and the transaction's.
      expect(connections.opened()).toBe(3);
      expect(connections.leftOpen()).toBe(0);
    });
  });

  it('refuses a busy timeout that is not a whole number of ms', async () => {
    const url = await createDatabase();
    await expect(createSqliteClient(url, { busyTimeoutMs: -1 })).rejects.toThrow(RangeError);
    await expect(createSqliteClient(url, { busyTimeoutMs: 1.5 })).rejects.toThrow(RangeError);
  });
});
