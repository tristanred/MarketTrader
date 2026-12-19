import { createClient, type Client, type InStatement } from '@libsql/client';

export async function createSqliteClient(url: string): Promise<Client> {
  const own = createClient({ url });
  await own.execute('PRAGMA foreign_keys = ON'); // OK: the driver adapter sets up its connections

  const connection = createClient({ url });
  await connection.execute('BEGIN IMMEDIATE'); // OK: transaction control
  const forward = (stmt: InStatement) => connection.execute(stmt); // OK: a statement Drizzle built
  await forward('SELECT 1');
  await connection.batch(['SELECT 1']); // OK
  await connection.execute('COMMIT'); // OK
  connection.close();
  return own;
}
