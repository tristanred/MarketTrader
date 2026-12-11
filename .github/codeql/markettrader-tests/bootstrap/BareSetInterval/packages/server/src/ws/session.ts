import { setInterval as timersSetInterval } from 'node:timers';
import * as timers from 'timers';
import { setInterval as everyTick } from 'timers/promises';

declare const app: { addHook(name: string, fn: () => Promise<void>): void };

// BAD: the sweep's old shape — unref'd and cleared on close, still bare.
export function sweep() {
  const timer = setInterval(() => {}, 30_000);
  timer.unref();
  app.addHook('onClose', async () => {
    clearInterval(timer);
  });
}

// BAD: through globalThis.
export function viaGlobalThis() {
  return globalThis.setInterval(() => {}, 1000);
}

// BAD: the timers module, named and namespace imports.
export function viaTimers() {
  timersSetInterval(() => {}, 1000);
  timers.setInterval(() => {}, 1000);
}

// BAD: the async-iterator form is a loop too.
export async function viaPromises() {
  for await (const _ of everyTick(1000)) break;
}

// OK: a one-shot timeout.
export function once() {
  setTimeout(() => {}, 1000).unref();
}
