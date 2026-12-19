#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { isatty } from 'node:tty';

// Runs tsx with the arguments it was given, from the package whose script called
// it, and keeps it off a piped stdin.
//
// `pnpm -r --parallel dev` hands every script a stdin pipe. `tsx watch` reads
// stdin for its restart key and passes the same pipe on to the program it runs.
// On Windows a pipe that one process is blocked reading stalls every other call
// on it, so the program freezes the moment anything opens `process.stdin` — and
// loading any ES module that imports the `process` builtin does, because Node
// reads every property of the builtin to build its exports. The server then
// hangs before it listens, with no output. A terminal is not a pipe and does
// not block, so the restart key is kept where there is one.
const stdin = isatty(0) ? 'inherit' : 'ignore';

const requireFromPackage = createRequire(path.join(process.cwd(), 'package.json'));
const tsxCli = requireFromPackage.resolve('tsx/cli');

const child = spawn(process.execPath, [tsxCli, ...process.argv.slice(2)], {
  stdio: [stdin, 'inherit', 'inherit'],
});

// Ctrl+C reaches the whole process group, tsx included, and tsx shuts its
// program down; this process only has to outlive that. A second SIGINT from
// here would make tsx force-kill a shutdown that is still in progress.
process.on('SIGINT', () => {});
process.on('SIGTERM', () => child.kill('SIGTERM'));

child.on('exit', (code) => process.exit(code ?? 1));
