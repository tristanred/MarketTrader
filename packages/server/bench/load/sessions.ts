import type { SeededPlayer, World } from '../helpers/seed.js';

const STALE_AFTER_MS = 8 * 60_000;
const WATCHLIST_SYMBOLS = 10;

/** One logged-in player the load client acts as. */
export interface Session extends SeededPlayer {
  /** Access token; `authorization` carries it ready for a header. */
  token: string;
  authorization: string;
  /** `refreshToken=<value>`, ready for a `cookie` header. */
  refreshCookie: string;
  /** The watchlist created for this player at setup. */
  watchlistId: string;
  issuedAt: number;
}

async function expectStatus(response: Response, expected: number, what: string): Promise<void> {
  if (response.status !== expected) {
    throw new Error(`${what}: expected ${expected}, got ${response.status} ${(await response.text()).slice(0, 200)}`);
  }
}

async function login(baseUrl: string, username: string, password: string): Promise<{ token: string; refreshCookie: string }> {
  const response = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  await expectStatus(response, 200, `login ${username}`);
  const { token } = (await response.json()) as { token: string };
  const cookie = response.headers.getSetCookie().find((c) => c.startsWith('refreshToken='));
  if (!cookie) throw new Error(`login ${username}: no refresh cookie`);
  return { token, refreshCookie: cookie.split(';')[0] ?? '' };
}

async function createWatchlist(baseUrl: string, authorization: string, symbols: readonly string[]): Promise<string> {
  const headers = { authorization, 'content-type': 'application/json' };
  const created = await fetch(`${baseUrl}/watchlists`, { method: 'POST', headers, body: JSON.stringify({ name: 'load' }) });
  await expectStatus(created, 201, 'create watchlist');
  const { id } = (await created.json()) as { id: string };
  for (const symbol of symbols) {
    const added = await fetch(`${baseUrl}/watchlists/${id}/items`, { method: 'POST', headers, body: JSON.stringify({ symbol }) });
    await expectStatus(added, 200, `watch ${symbol}`);
  }
  return id;
}

/**
 * Logs `count` of the seeded players in and gives each a watchlist. One at a
 * time: a login is an argon2 verification, and a burst of them would be a load
 * test of its own before the first scenario starts.
 */
export async function openSessions(baseUrl: string, world: World, count: number): Promise<Session[]> {
  if (count > world.players.length) throw new Error(`need ${count} players, the seeded game has ${world.players.length}`);
  const sessions: Session[] = [];
  for (const player of world.players.slice(0, count)) {
    const { token, refreshCookie } = await login(baseUrl, player.username, world.password);
    const authorization = `Bearer ${token}`;
    const watchlistId = await createWatchlist(baseUrl, authorization, world.symbols.slice(0, WATCHLIST_SYMBOLS));
    sessions.push({ ...player, token, authorization, refreshCookie, watchlistId, issuedAt: Date.now() });
  }
  return sessions;
}

/**
 * Renews every session whose access token is past half its 15-minute life, so
 * no scenario starts with a token that expires under it.
 */
export async function keepFresh(baseUrl: string, world: World, sessions: Session[]): Promise<void> {
  for (const session of sessions) {
    if (Date.now() - session.issuedAt < STALE_AFTER_MS) continue;
    const { token, refreshCookie } = await login(baseUrl, session.username, world.password);
    Object.assign(session, { token, authorization: `Bearer ${token}`, refreshCookie, issuedAt: Date.now() });
  }
}
