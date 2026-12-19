// Another process holding the database's write lock, for tests/db/sqlite-client.test.ts.
// Usage: node hold-write-lock.mjs <database url> <release file> <ms held after release>
//
// Prints `locked` once it holds the lock, then keeps it until the release file exists and for
// the given time after that. The caller blocks its event loop while it waits for the lock, so
// it cannot signal this process during the wait: it creates the file just before.
import { existsSync } from 'node:fs';
import { createClient } from '@libsql/client';

const [url, releaseFile, heldAfterReleaseMs] = process.argv.slice(2);
const client = createClient({ url });
await client.execute('BEGIN IMMEDIATE');
process.stdout.write('locked\n');

const release = async () => {
  await client.execute('COMMIT');
  client.close();
  process.exit(0);
};
const poll = setInterval(() => {
  if (!existsSync(releaseFile)) return;
  clearInterval(poll);
  setTimeout(release, Number(heldAfterReleaseMs));
}, 10);
// A test that died must not leave this process holding the lock.
setTimeout(() => process.exit(1), 30_000).unref();
