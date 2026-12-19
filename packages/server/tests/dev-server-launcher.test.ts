import { afterEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const serverRoot = path.resolve(import.meta.dirname, '..');
const launcher = path.resolve(serverRoot, '..', '..', 'scripts', 'dev-server.mjs');

/** Kills the launcher and everything under it: tsx's watcher and the program it runs. */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // The group is already gone.
    }
  }
}

function waitForOutput(child: ChildProcess, marker: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => {
      reject(new Error(`no "${marker}" within ${timeoutMs} ms; output so far: ${output}`));
    }, timeoutMs);
    const collect = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(marker)) {
        clearTimeout(timer);
        resolve(output);
      }
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
  });
}

describe('scripts/dev-server.mjs', () => {
  let child: ChildProcess | undefined;
  let dir: string | undefined;

  afterEach(() => {
    if (child) killTree(child);
    if (dir) rmSync(dir, { recursive: true, force: true });
    child = undefined;
    dir = undefined;
  });

  it('starts a watched program that imports node:process while stdin is a pipe', async () => {
    // Regression: `pnpm -r --parallel dev` gives every script a piped stdin, and
    // `tsx watch` reads it for its restart key. Importing the `process` builtin
    // from an ES module makes Node open `process.stdin`, which on Windows blocks
    // for as long as another process is reading that same pipe — the server
    // froze while loading and never listened.
    dir = mkdtempSync(path.join(tmpdir(), 'dev-server-launcher-'));
    const program = path.join(dir, 'program.mjs');
    writeFileSync(program, "import * as proc from 'node:process';\nconsole.log('loaded', typeof proc.pid);\n");

    child = spawn(process.execPath, [launcher, 'watch', program], {
      cwd: serverRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    await expect(waitForOutput(child, 'loaded number', 20_000)).resolves.toContain('loaded number');
  }, 30_000);
});
