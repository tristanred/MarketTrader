import '@testing-library/jest-dom/vitest';

// jsdom has no ResizeObserver, and Radix's floating layers (Popover) reach
// for it on mount.
if (!('ResizeObserver' in globalThis)) {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
