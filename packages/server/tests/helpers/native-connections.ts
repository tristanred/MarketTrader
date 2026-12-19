import { createRequire } from 'module';
import { vi } from 'vitest';

interface NativeConnectionClass {
  prototype: { prepare(sql: string): unknown; exec(sql: string): unknown; close(): void };
}

// The native connection class under `@libsql/client`. It is that package's dependency, not
// this one's, so it is resolved from there; both then share the one loaded module.
const requireFromHere = createRequire(import.meta.url);
const NativeConnection = createRequire(requireFromHere.resolve('@libsql/client'))('libsql') as NativeConnectionClass;

/**
 * Counts the native libsql connections used and closed from this call on. A connection left
 * for the garbage collector to close is what crashes the process on Windows (an access
 * violation in the native library, at random) and keeps its file locked. Undo with
 * `vi.restoreAllMocks()`.
 */
export function watchNativeConnections(): { opened: () => number; leftOpen: () => number } {
  const prepare = vi.spyOn(NativeConnection.prototype, 'prepare');
  const exec = vi.spyOn(NativeConnection.prototype, 'exec');
  const close = vi.spyOn(NativeConnection.prototype, 'close');

  const opened = (): Set<unknown> => new Set<unknown>([...prepare.mock.contexts, ...exec.mock.contexts]);
  return {
    opened: () => opened().size,
    leftOpen: () => {
      const closed = new Set<unknown>(close.mock.contexts);
      return [...opened()].filter((connection) => !closed.has(connection)).length;
    },
  };
}
