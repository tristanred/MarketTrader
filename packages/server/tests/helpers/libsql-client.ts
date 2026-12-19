import {
  createClient,
  LibsqlError,
  type Client,
  type InStatement,
  type ResultSet,
  type Transaction,
  type TransactionMode,
} from '@libsql/client';

const BEGIN: Record<TransactionMode, string> = {
  write: 'BEGIN IMMEDIATE',
  read: 'BEGIN TRANSACTION READONLY',
  deferred: 'BEGIN DEFERRED',
};

/**
 * A libsql client for tests that closes every connection it opens.
 *
 * `@libsql/client` 0.14 runs a transaction on the client's connection, detaches it, and never
 * closes it — not on commit, not on `client.close()` — so it stays open until it is garbage
 * collected. Two things follow on Windows: the database file cannot be deleted meanwhile, and
 * the native library sometimes kills the process with an access violation when the collector
 * finalizes connections that were never closed (the more of them, the likelier). Here each
 * transaction gets a connection of its own, closed when it commits or rolls back, and `close()`
 * also closes the connection of any transaction still open.
 */
export function createTestClient(url: string): Client {
  const client = createClient({ url });
  const openTransactions = new Set<Client>();
  const closeClient = client.close.bind(client);

  client.transaction = (mode: TransactionMode = 'write') => beginOnOwnConnection(url, mode, openTransactions);
  client.close = () => {
    for (const connection of openTransactions) connection.close();
    openTransactions.clear();
    closeClient();
  };
  return client;
}

async function beginOnOwnConnection(
  url: string,
  mode: TransactionMode,
  openTransactions: Set<Client>,
): Promise<Transaction> {
  // Never call `transaction()` on this client: `execute()` keeps using its one connection,
  // which is what lets `close()` reach it.
  const connection = createClient({ url });
  openTransactions.add(connection);
  let settled = false;

  // Closing a connection rolls back whatever transaction it still has open.
  const settle = (): void => {
    settled = true;
    openTransactions.delete(connection);
    connection.close();
  };
  const execute = (stmt: InStatement): Promise<ResultSet> => {
    if (settled) throw new LibsqlError('The transaction is closed', 'TRANSACTION_CLOSED');
    return connection.execute(stmt);
  };

  try {
    await connection.execute(BEGIN[mode]);
  } catch (err) {
    settle();
    throw err;
  }

  return {
    execute: async (stmt) => execute(stmt),
    batch: async (stmts) => {
      const results: ResultSet[] = [];
      for (const stmt of stmts) results.push(await execute(stmt));
      return results;
    },
    executeMultiple: async () => {
      // The client's own `executeMultiple` rolls back any transaction open on its connection.
      throw new Error('executeMultiple is not supported inside a test transaction');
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
    close: () => {
      if (!settled) settle();
    },
    get closed() {
      return settled;
    },
  };
}
