const AUTH_PAGES = /^\/(login|register)(?:[/?#]|$)/;

/** Router state `ProtectedRoute` attaches when it sends a signed-out visitor to an auth page. */
export interface ReturnState {
  /** The in-app path (with query and hash) the visitor asked for. */
  from: string;
}

/**
 * Where to send someone once they are signed in: the page they were turned
 * away from, or `/`. Anything that is not a plain in-app path falls back to
 * `/`, so router state can never carry a visitor to another origin.
 */
export function returnPathFrom(state: unknown): string {
  if (typeof state !== 'object' || state === null || !('from' in state)) return '/';
  const { from } = state;
  if (typeof from !== 'string' || !from.startsWith('/')) return '/';
  // `//host` and `/\host` are read by browsers as another origin.
  if (from.startsWith('//') || from.startsWith('/\\')) return '/';
  return AUTH_PAGES.test(from) ? '/' : from;
}
