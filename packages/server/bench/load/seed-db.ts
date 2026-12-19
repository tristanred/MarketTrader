import { writeFileSync } from 'node:fs';
import { closeBenchDb, openBenchDb } from '../helpers/db.js';
import { seedWorld, type WorldSpec } from '../helpers/seed.js';

// Child entry of the load runner: migrates the database named by DATABASE_URL,
// seeds one game, and writes what it created to the manifest file. It runs
// before the server starts, so the two never write the same file at once.
const [specJson, manifestFile] = process.argv.slice(2);
if (!specJson || !manifestFile) {
  console.error('usage: seed-db.ts <WorldSpec as JSON> <manifest file>');
  process.exit(2);
}

const db = await openBenchDb();
const world = await seedWorld(db, JSON.parse(specJson) as WorldSpec);
await closeBenchDb();
// Written only after the close: the runner reads this file, not the exit code,
// to know the database is complete (see `seed` in server.ts).
writeFileSync(manifestFile, JSON.stringify(world));
