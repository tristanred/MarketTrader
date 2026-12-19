import {
  createClient,
  LibsqlError,
  type Client,
  type InStatement,
  type Replicated,
  type ResultSet,
  type Transaction,
  type TransactionMode,
} from '@libsql/client';

const BEGIN: Record<TransactionMode, string> = {
  write: 'BEGIN IMMEDIATE',
  read: 'BEGIN TRANSACTION READONLY',
  deferred: 'BEGIN DEFERRED',
};

// Enforced per connection. This libsql build defaults to on; the schema's cascade and
// restrict actions must not depend on how the native library was compiled.
const FOREIGN_KEYS_ON = 'PRAGMA foreign_keys = ON';

function busyTimeout(ms: number): string {
  return `PRAGMA busy_timeout = ${ms}`;
}

function isBusy(err: unknown): boolean {
  return err instanceof LibsqlError && err.code.startsWith('SQLITE_BUSY');
}

/** Options of {@link createSqliteClient}. */
export interface SqliteClientOptions {
  /**
   * How long, in ms, a write waits for a lock that another process holds on the database
   * file. 0 (the default) fails at once with `SQLITE_BUSY`. A lock held by a transaction of
   * this client is never waited for, whatever the value. Above 0, this must be the only
   * client the process has on the database.
   */
  busyTimeoutMs?: number;
}

/**
 * Opens a libsql client on a local SQLite database that closes every connection it opens.
 * Each transaction runs on a connection of its own, closed when it commits or rolls back;
 * everything else runs on the client's own connection. Foreign keys are enforced on all of
 * them. `url` is a file or a shared-cache in-memory database (`file::memory:?cache=shared`).
 *
 * @throws RangeError for a private in-memory database, which a transaction's connection
 *   could not open, or a `busyTimeoutMs` that is not a whole number of ms ≥ 0.
 */
export async function createSqliteClient(url: string, options: SqliteClientOptions = {}): Promise<Client> {
  const busyTimeoutMs = options.busyTimeoutMs ?? 0;
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new RangeError(`busyTimeoutMs must be a whole number of ms ≥ 0, got ${busyTimeoutMs}`);
  }
  if (url.includes(':memory:') && !url.includes('cache=shared')) {
    throw new RangeError(`An in-memory database must be shared between connections (file::memory:?cache=shared), got ${url}`);
  }
  const own = createClient({ url });
  await own.execute(FOREIGN_KEYS_ON);
  return new SqliteClient(url, busyTimeoutMs, own);
}

/**
 * Why this exists rather than the driver's own client:
 *
 * `@libsql/client` 0.14 runs a transaction on the client's connection, detaches it, and never
 * closes it — not on commit, not on `client.close()`. It stays open until it is garbage
 * collected, and on Windows the native library sometimes kills the process with an access
 * violation when the collector finalizes connections that were never closed.
 *
 * libsql's local client is synchronous: a statement runs inside the call to `execute`, before
 * the promise is returned. Two things here rest on that. A statement that waits for a lock
 * blocks the event loop, so waiting for a lock that this process holds can only end in
 * `SQLITE_BUSY`, after freezing the server for the whole timeout. And statements issued one
 * after another with no `await` between them run with nothing of this process in between.
 */
class SqliteClient implements Client {
  readonly protocol = 'file';
  closed = false;

  readonly #url: string;
  readonly #busyTimeoutMs: number;
  /** Ends each transaction that has not settled: rolls it back and closes its connection. */
  readonly #openTransactions = new Set<() => void>();
  #own: Client;
  #ownBusyTimeoutMs = 0;

  constructor(url: string, busyTimeoutMs: number, own: Client) {
    this.#url = url;
    this.#busyTimeoutMs = busyTimeoutMs;
    this.#own = own;
  }

  execute(stmt: InStatement): Promise<ResultSet> {
    return this.#onOwnConnection((connection) => connection.execute(stmt));
  }

  batch(stmts: Array<InStatement>, mode?: TransactionMode): Promise<Array<ResultSet>> {
    return this.#onOwnConnection((connection) => connection.batch(stmts, mode));
  }

  migrate(stmts: Array<InStatement>): Promise<Array<ResultSet>> {
    return this.#onOwnConnection((connection) => connection.migrate(stmts));
  }

  executeMultiple(sql: string): Promise<void> {
    return this.#onOwnConnection((connection) => connection.executeMultiple(sql));
  }

  sync(): Promise<Replicated> {
    return this.#onOwnConnection((connection) => connection.sync());
  }

  async transaction(mode: TransactionMode = 'write'): Promise<Transaction> {
    this.#checkNotClosed();
    const connection = createClient({ url: this.#url });

    // Nothing is awaited from here to the BEGIN, so no other transaction of this client can
    // start in between. With none open, whoever holds the write lock is another process, and
    // waiting for it can succeed. The timeout comes off again once the lock is taken:
    // nothing this transaction meets later may make it wait.
    const waits = mode === 'write' && this.#busyTimeoutMs > 0 && this.#openTransactions.size === 0;
    const statements = waits
      ? [FOREIGN_KEYS_ON, busyTimeout(this.#busyTimeoutMs), BEGIN[mode], busyTimeout(0)]
      : [FOREIGN_KEYS_ON, BEGIN[mode]];
    const begun = Promise.all(statements.map((sql) => connection.execute(sql)));

    let settled = false;
    const settle = (): void => {
      settled = true;
      this.#openTransactions.delete(abandon);
      connection.close();
    };
    const abandon = (): void => {
      if (settled) return;
      // The lock must not outlive this call: libsql keeps a closed connection, and what it
      // holds, until its statements are garbage collected. There may be nothing to roll back
      // (a BEGIN that failed, a transaction SQLite already ended), which is the same outcome.
      void connection.execute('ROLLBACK').catch(() => undefined);
      settle();
    };
    const execute = async (stmt: InStatement): Promise<ResultSet> => {
      if (settled) throw new LibsqlError('The transaction is closed', 'TRANSACTION_CLOSED');
      return connection.execute(stmt);
    };
    this.#openTransactions.add(abandon);

    try {
      await begun;
    } catch (err) {
      abandon();
      throw err;
    }

    return {
      execute,
      batch: async (stmts) => {
        const results: ResultSet[] = [];
        for (const stmt of stmts) results.push(await execute(stmt));
        return results;
      },
      executeMultiple: async () => {
        // The driver's `executeMultiple` rolls back any transaction open on its connection.
        throw new LibsqlError('executeMultiple is not supported inside a transaction', 'NOT_SUPPORTED');
      },
      // A commit that fails leaves the transaction open, as libsql does, for the caller's rollback.
      commit: async () => {
        await execute('COMMIT');
        settle();
      },
      rollback: async () => {
        if (settled) return;
        try {
          await connection.execute('ROLLBACK');
        } finally {
          settle();
        }
      },
      close: abandon,
      get closed() {
        return settled;
      },
    };
  }

  /** Closes the client's own connection and that of every transaction still open, rolling those back. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const abandon of [...this.#openTransactions]) abandon();
    this.#own.close();
  }

  async #onOwnConnection<T>(work: (connection: Client) => Promise<T>): Promise<T> {
    this.#checkNotClosed();
    const connection = this.#own;
    // The own connection waits for a lock only while no transaction of this client is open,
    // for the same reason a transaction's BEGIN does. The PRAGMA is issued right before the
    // work, with no `await` between them, and only when the setting has to change.
    const wanted = this.#openTransactions.size === 0 ? this.#busyTimeoutMs : 0;
    const tuned = wanted === this.#ownBusyTimeoutMs ? undefined : connection.execute(busyTimeout(wanted));
    this.#ownBusyTimeoutMs = wanted;
    try {
      const [result] = await Promise.all([work(connection), tuned]);
      return result;
    } catch (err) {
      if (isBusy(err) && this.#own === connection && !this.closed) await this.#replaceOwnConnection();
      throw err;
    }
  }

  // A statement that fails with SQLITE_BUSY stays active on its connection until it is
  // garbage collected: libsql does not reset it. Until then the connection cannot end a
  // transaction. Its reads stay on one snapshot, and a write on it is reported as done but
  // is never committed, keeps the write lock, and is dropped when the statement is
  // collected. A new connection has no such statement.
  async #replaceOwnConnection(): Promise<void> {
    const stale = this.#own;
    this.#own = createClient({ url: this.#url });
    this.#ownBusyTimeoutMs = 0;
    const ready = this.#own.execute(FOREIGN_KEYS_ON);
    stale.close();
    await ready;
  }

  #checkNotClosed(): void {
    if (this.closed) throw new LibsqlError('The client is closed', 'CLIENT_CLOSED');
  }
}
