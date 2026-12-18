/**
 * Lifecycle state of a game, derived from `startDate`/`endDate` at read time.
 * - `pending` — not yet started (before `startDate`)
 * - `active`  — trading window is open
 * - `ended`   — past `endDate` or manually closed
 */
export type GameStatus = 'pending' | 'active' | 'ended';

/**
 * Discoverability of a game.
 * - `public`  — listed in `GET /games/browse` for users who have not joined
 * - `private` — reachable only via its ID or invite code
 */
export type GameVisibility = 'public' | 'private';

/** Full game entity as returned by the API. All dates are ISO 8601 strings. */
export interface Game {
  id: string;
  name: string;
  /** ISO 8601. Trading opens when the server clock reaches this value. */
  startDate: string;
  /** ISO 8601. Trading closes when the server clock reaches this value. */
  endDate: string;
  /** Virtual USD each player starts with. Default: $100,000. */
  startingBalance: number;
  /**
   * When true, the trade UI exposes SELL SHORT and BUY TO COVER actions.
   * Backend rejects short-direction trades when this is false. Defaults to
   * false on game creation.
   */
  allowShortSelling: boolean;
  /** When true, limit orders may be placed. Server rejects with 409 LIMIT_ORDERS_DISABLED otherwise. */
  allowLimitOrders: boolean;
  /** When true, stop / stop-limit orders may be placed. Server rejects with 409 STOP_ORDERS_DISABLED otherwise. */
  allowStopOrders: boolean;
  /** When true, bracket orders may be placed. Server rejects with 409 BRACKET_ORDERS_DISABLED otherwise. */
  allowBracketOrders: boolean;
  /** When true, `timeInForce='gtc'` is accepted. Server rejects with 409 GTC_DISABLED otherwise. */
  allowGTC: boolean;
  /**
   * When false, the achievement engine ignores every event for this game.
   * Defaults to true on game creation.
   */
  achievementsEnabled: boolean;
  visibility: GameVisibility;
  /** Short share token. Null until minted; only ever returned to members. */
  inviteCode: string | null;
  status: GameStatus;
  /** ID of the user who created the game. */
  createdBy: string;
  createdAt: string;
}

/** POST /games request body. */
export interface CreateGameRequest {
  name: string;
  /** ISO 8601 datetime string. Must be before `endDate`. */
  startDate: string;
  /** ISO 8601 datetime string. Must be after `startDate`. */
  endDate: string;
  /** Virtual USD starting balance. Must be positive. */
  startingBalance: number;
  /** Defaults to false when omitted. */
  allowShortSelling?: boolean;
  /** Defaults to false when omitted. */
  allowLimitOrders?: boolean;
  /** Defaults to false when omitted. */
  allowStopOrders?: boolean;
  /** Defaults to false when omitted. */
  allowBracketOrders?: boolean;
  /** Defaults to false when omitted. */
  allowGTC?: boolean;
  /** Defaults to true when omitted. */
  achievementsEnabled?: boolean;
  /** Defaults to `'public'` when omitted. */
  visibility?: GameVisibility;
}

/** `PATCH /games/:id` request body. Creator-only. */
export interface UpdateGameRequest {
  visibility: GameVisibility;
}

/**
 * `POST /games/:id/join` request body. `inviteCode` is required to join a
 * private game and ignored for public ones; case-insensitive.
 */
export interface JoinGameRequest {
  inviteCode?: string;
}

/** A single player's rank entry as returned in the game leaderboard. */
export interface LeaderboardEntry {
  /** The player's userId (matches {@link Game.createdBy}). */
  playerId: string;
  /** The player's gamePlayerId — used to scope per-game queries (achievements, etc.). */
  gamePlayerId: string;
  username: string;
  /**
   * Cash, including what the player's open buy orders hold — so it never moves
   * when an order is placed or cancelled. Excludes the market value of positions.
   */
  cashBalance: number;
  /** `cashBalance` + the market value of every share owned (open sells' shares included). */
  totalValue: number;
  /** 1-based rank by descending `totalValue`. */
  rank: number;
}

/** Game detail response from `GET /games/:id` — includes the current leaderboard. */
export interface GameWithLeaderboard extends Game {
  leaderboard: LeaderboardEntry[];
  /**
   * The viewer's gamePlayerId — used by frontend hooks (achievements toast,
   * ack endpoint) to scope per-player operations without needing a separate
   * lookup. Null when the viewer is not (yet) a member of this game.
   */
  viewerGamePlayerId: string | null;
}

/**
 * One row of `GET /games/browse` — a public game the caller has not joined.
 * Deliberately omits `inviteCode` and the order-type flags: this is the only
 * endpoint that discloses games to non-members, so it stays minimal.
 */
export interface BrowsableGame {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
  startingBalance: number;
  status: GameStatus;
  /** Number of players currently enrolled. */
  playerCount: number;
  /** Username of the game's creator. */
  createdByUsername: string;
  createdAt: string;
}

/**
 * `GET /games/browse` response: one page of {@link BrowsableGame}s, newest first.
 * `total` counts every browsable game, not just this page, so a client knows
 * whether another page exists.
 */
export interface BrowseGamesResponse {
  games: BrowsableGame[];
  total: number;
}

/**
 * `GET /games/by-code/:code` response — enough to render a join prompt
 * without disclosing game internals to someone who only holds a code.
 */
export interface GameByCodeResponse {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
  startingBalance: number;
  status: GameStatus;
  playerCount: number;
  createdByUsername: string;
  /** True when the caller is already enrolled, so the UI can route straight in. */
  alreadyMember: boolean;
}
