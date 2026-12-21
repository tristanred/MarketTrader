import { sqliteTable, text, real, integer, unique, primaryKey, index, check } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

/** Registered platform accounts. One user can participate in many games. */
export const users = sqliteTable(
  'users',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    username: text('username').notNull().unique(),
    passwordHash: text('password_hash').notNull(),
    /** When true, login is rejected with 403. Set by admins via PATCH /admin/users/:id. */
    disabled: integer('disabled', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at')
      .default(sql`(datetime('now'))`)
      .notNull(),
    /**
     * `request.ip` at `POST /auth/register`. Counts registrations per network and
     * links sibling accounts on the admin page. Null for accounts created before
     * it was recorded. Personal data — listed in docs/pii-inventory.md.
     */
    registrationIp: text('registration_ip'),
  },
  (t) => [index('users_registration_ip_created_idx').on(t.registrationIp, t.createdAt)],
);

/**
 * Authorization groups. Currently a single seeded row: `admin`. Membership is
 * tracked in {@link userGroups}. Users with no group have no special privileges.
 */
export const groups = sqliteTable('groups', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: text('name').notNull().unique(),
  createdAt: text('created_at')
    .default(sql`(datetime('now'))`)
    .notNull(),
});

/**
 * Join table assigning users to authorization groups. Both sides cascade so
 * deleting a user or a group automatically tidies up memberships.
 */
export const userGroups = sqliteTable(
  'user_groups',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    groupId: text('group_id')
      .notNull()
      .references(() => groups.id, { onDelete: 'cascade' }),
    createdAt: text('created_at')
      .default(sql`(datetime('now'))`)
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.groupId] })],
);

/**
 * Append-only audit log for every action performed via the `/admin/*` API.
 * Written inside the same transaction as the action it records — so failed
 * actions leave no log entry, and a logged entry is guaranteed durable.
 *
 * `before`/`after`/`metadata` are JSON-encoded text blobs (parsed at read time
 * by `GET /admin/audit`). `targetId` is nullable for system-level actions.
 */
export const adminAuditLog = sqliteTable('admin_audit_log', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  adminUserId: text('admin_user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'restrict' }),
  action: text('action').notNull(),
  targetType: text('target_type').notNull(),
  targetId: text('target_id'),
  before: text('before'),
  after: text('after'),
  metadata: text('metadata'),
  createdAt: text('created_at')
    .default(sql`(datetime('now'))`)
    .notNull(),
});

/**
 * Trading tournament instances. `status` is stored here but always recomputed
 * from `startDate`/`endDate` at read time via `GameLifecycle.recomputeStatus`.
 * Dates are stored as ISO 8601 text (SQLite has no native date type).
 */
export const games = sqliteTable('games', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: text('name').notNull(),
  startDate: text('start_date').notNull(),
  endDate: text('end_date').notNull(),
  startingBalance: real('starting_balance').notNull().default(100000),
  allowShortSelling: integer('allow_short_selling', { mode: 'boolean' })
    .notNull()
    .default(false),
  allowLimitOrders: integer('allow_limit_orders', { mode: 'boolean' })
    .notNull()
    .default(false),
  allowStopOrders: integer('allow_stop_orders', { mode: 'boolean' })
    .notNull()
    .default(false),
  allowBracketOrders: integer('allow_bracket_orders', { mode: 'boolean' })
    .notNull()
    .default(false),
  allowGTC: integer('allow_gtc', { mode: 'boolean' })
    .notNull()
    .default(false),
  /** When false, the achievement engine ignores every event for this game. */
  achievementsEnabled: integer('achievements_enabled', { mode: 'boolean' })
    .notNull()
    .default(true),
  /** Public games appear in `GET /games/browse`; private games are reachable only by ID or invite code. */
  visibility: text('visibility', { enum: ['public', 'private'] })
    .notNull()
    .default('public'),
  /**
   * Short shareable token used by `/join/:code`. Nullable because the column
   * was added to a populated table and migrations are never hand-edited —
   * pre-existing games mint a code on first share.
   */
  inviteCode: text('invite_code').unique(),
  status: text('status', { enum: ['pending', 'active', 'ended'] })
    .notNull()
    .default('pending'),
  createdBy: text('created_by')
    .notNull()
    .references(() => users.id, { onDelete: 'restrict' }),
  createdAt: text('created_at')
    .default(sql`(datetime('now'))`)
    .notNull(),
  /**
   * ISO 8601 timestamp set when the portfolio-snapshot worker has compacted
   * this game's `portfolio_snapshots` rows to one-per-player-per-day.
   * Null while the game is active, or for ended games that haven't been
   * processed yet. Compaction is idempotent but skipping already-compacted
   * games keeps the per-tick scan bounded.
   */
  snapshotsCompactedAt: text('snapshots_compacted_at'),
}, (t) => [index('games_created_by_created_at_idx').on(t.createdBy, t.createdAt)]);

/**
 * Join table between users and games. Each row represents one player in one game.
 * `cashBalance` is updated atomically within the trade transaction.
 * The `(gameId, userId)` unique constraint prevents duplicate enrollments.
 */
export const gamePlayers = sqliteTable(
  'game_players',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    gameId: text('game_id')
      .notNull()
      .references(() => games.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    cashBalance: real('cash_balance').notNull(),
    joinedAt: text('joined_at')
      .default(sql`(datetime('now'))`)
      .notNull(),
    /**
     * High-water mark of the latest `unlocked_at` timestamp this player has
     * acknowledged seeing as a toast. Used by the WS connect-time replay to
     * avoid re-sending unlocks the player has already toasted. Advanced via
     * `POST /api/games/:gameId/players/:gamePlayerId/achievements/ack`.
     */
    lastSeenUnlockAt: text('last_seen_unlock_at'),
  },
  (t) => [
    unique().on(t.gameId, t.userId),
    index('game_players_user_joined_idx').on(t.userId, t.joinedAt),
  ],
);

/**
 * Current stock holdings per player per game. One row per (gamePlayerId, symbol).
 * `quantity` is the shares the player owns, always a positive integer; the row is deleted
 * when it reaches 0. Shares committed to open sell orders stay here, counted in
 * `reservedQuantity`. `avgCostBasis` is recalculated as a weighted average on each buy.
 */
export const portfolios = sqliteTable(
  'portfolios',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    gamePlayerId: text('game_player_id')
      .notNull()
      .references(() => gamePlayers.id, { onDelete: 'cascade' }),
    symbol: text('symbol').notNull(),
    quantity: integer('quantity').notNull(),
    /**
     * How many of `quantity` are committed to the player's open sell orders (pending or
     * working, excluding bracket take-profit/stop-loss legs). `quantity - reservedQuantity`
     * is what can still be sold.
     */
    reservedQuantity: integer('reserved_quantity').notNull().default(0),
    avgCostBasis: real('avg_cost_basis').notNull(),
    /**
     * ISO 8601 timestamp captured on the buy that transitions quantity from 0 → positive.
     * Unchanged by add-on buys; the row (and column) cease to exist on full close. Used by
     * achievements that measure hold duration of the current position.
     */
    openedAt: text('opened_at'),
  },
  (t) => [
    unique().on(t.gamePlayerId, t.symbol),
    // An open sell order can never hold more shares than the position has, whichever
    // code path wrote the row.
    check(
      'portfolios_reserved_within_quantity',
      sql`${t.reservedQuantity} >= 0 AND ${t.reservedQuantity} <= ${t.quantity}`,
    ),
  ],
);

/**
 * Trade lifecycle record. Status semantics:
 * - `executed`: filled immediately at `price` and frozen.
 * - `pending`:  market order queued outside market hours (settled by the
 *   market-hours worker). `reservedPrice`/`reservedCash` lock the estimate.
 * - `working`:  resting limit/stop/stop_limit/bracket order awaiting a price
 *   trigger. `orderType` + `limitPrice`/`stopPrice` describe the trigger.
 * - `cancelled`: user cancel, TIF expiry, OCO-sibling fill, or insufficient
 *   resources at fill. `cancelReason` records why.
 *
 * Brackets are modeled as three rows: a parent (`bracketRole='entry'`) plus
 * two children with `parentTradeId` pointing back. Children stay `working`
 * until the parent fills; the trigger evaluator skips a working child whose
 * parent isn't yet `executed`.
 */
export const trades = sqliteTable('trades', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  gamePlayerId: text('game_player_id')
    .notNull()
    .references(() => gamePlayers.id, { onDelete: 'cascade' }),
  symbol: text('symbol').notNull(),
  direction: text('direction', { enum: ['buy', 'sell'] }).notNull(),
  quantity: integer('quantity').notNull(),
  status: text('status', { enum: ['pending', 'working', 'executed', 'cancelled'] })
    .notNull()
    .default('executed'),
  orderType: text('order_type', {
    enum: ['market', 'limit', 'stop', 'stop_limit', 'bracket'],
  })
    .notNull()
    .default('market'),
  timeInForce: text('time_in_force', { enum: ['day', 'gtc'] }).notNull().default('day'),
  limitPrice: real('limit_price'),
  stopPrice: real('stop_price'),
  /** For stop_limit: set to ISO timestamp once the stop has triggered; null until then. */
  stopTriggeredAt: text('stop_triggered_at'),
  /** Bracket children point at their parent (entry) row. Null on parents. */
  parentTradeId: text('parent_trade_id'),
  bracketRole: text('bracket_role', { enum: ['entry', 'take_profit', 'stop_loss'] }),
  /** Convenience copies on a bracket parent — TP/SL children's prices. Null on non-brackets. */
  takeProfitPrice: real('take_profit_price'),
  stopLossPrice: real('stop_loss_price'),
  /** ISO 8601 expiry for day-TIF orders; null for GTC. */
  expiresAt: text('expires_at'),
  reservedPrice: real('reserved_price'),
  reservedCash: real('reserved_cash'),
  price: real('price'),
  placedAt: text('placed_at')
    .default(sql`(datetime('now'))`)
    .notNull(),
  executedAt: text('executed_at'),
  cancelledAt: text('cancelled_at'),
  cancelReason: text('cancel_reason'),
}, (t) => [
  // The pending/working worker scans by status on every tick.
  index('trades_status_idx').on(t.status),
  // Per-player open-order lists filter by (gamePlayerId, status).
  index('trades_player_status_idx').on(t.gamePlayerId, t.status),
]);

/**
 * Short-lived quote cache (30-second TTL). Keyed by ticker symbol.
 * Used by `CachedProvider` to avoid redundant upstream API calls and by
 * the leaderboard query to value portfolios without hitting the provider.
 */
export const stockPriceCache = sqliteTable('stock_price_cache', {
  symbol: text('symbol').primaryKey(),
  price: real('price').notNull(),
  change: real('change').notNull(),
  changePercent: real('change_percent').notNull(),
  volume: integer('volume'),
  open: real('open'),
  high: real('high'),
  low: real('low'),
  /** ISO time `price` last traded upstream; null when the provider did not say. */
  priceAt: text('price_at'),
  /** Session `price` was printed in (`PriceSession`); null when unknown. */
  priceSession: text('price_session'),
  fetchedAt: text('fetched_at')
    .default(sql`(datetime('now'))`)
    .notNull(),
});

/**
 * User-owned watchlists. Each user can have multiple lists with distinct
 * names. Watchlists are global to a user (not scoped to a single game).
 */
export const watchlists = sqliteTable(
  'watchlists',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    createdAt: text('created_at')
      .default(sql`(datetime('now'))`)
      .notNull(),
  },
  (t) => [unique().on(t.userId, t.name)],
);

/**
 * Symbols on a watchlist. Ordered by `addedAt` for stable display.
 * Cascades on watchlist delete. `(watchlistId, symbol)` is unique so adding
 * an already-present symbol is a no-op. `note` is the user's free-form memo
 * for the symbol and dies with the row when the symbol is removed.
 */
export const watchlistItems = sqliteTable(
  'watchlist_items',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    watchlistId: text('watchlist_id')
      .notNull()
      .references(() => watchlists.id, { onDelete: 'cascade' }),
    symbol: text('symbol').notNull(),
    /** Free-form user memo for this symbol. Null when never written; capped at 1000 chars by the route. */
    note: text('note'),
    addedAt: text('added_at')
      .default(sql`(datetime('now'))`)
      .notNull(),
  },
  (t) => [unique().on(t.watchlistId, t.symbol)],
);

/**
 * Server-managed runtime configuration. Keys are stable strings; values are
 * JSON-encoded text (the service layer handles encoding/decoding). Phase 2
 * ships exactly one key: `ticker_tape_symbols`. Admin editing arrives in phase 4.
 */
export const systemSettings = sqliteTable('system_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: text('updated_at')
    .default(sql`(datetime('now'))`)
    .notNull(),
  /** User id of the most recent writer; null when seeded by the server. */
  updatedBy: text('updated_by'),
});

/**
 * Periodic capture of every player's total portfolio value, written by the
 * portfolio-snapshot worker every {@link liveBootConfig.PORTFOLIO_SNAPSHOT_INTERVAL_MS}
 * and on-demand after each trade execution. Powers the leaderboard race chart
 * and per-row sparklines. `rank` is denormalised — recomputing rank from
 * `totalValue` at read time would require every player's value at every
 * timestamp, so we capture it once at write time.
 *
 * Ended games are compacted to one row per player per day (last-of-day);
 * active games keep full 5-minute resolution.
 */
export const portfolioSnapshots = sqliteTable(
  'portfolio_snapshots',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    gameId: text('game_id')
      .notNull()
      .references(() => games.id, { onDelete: 'cascade' }),
    gamePlayerId: text('game_player_id')
      .notNull()
      .references(() => gamePlayers.id, { onDelete: 'cascade' }),
    capturedAt: text('captured_at')
      .default(sql`(datetime('now'))`)
      .notNull(),
    totalValue: real('total_value').notNull(),
    rank: integer('rank').notNull(),
  },
  (t) => [
    index('portfolio_snapshots_game_time_idx').on(t.gameId, t.capturedAt),
    index('portfolio_snapshots_player_time_idx').on(t.gamePlayerId, t.capturedAt),
  ],
);

/**
 * Per-player per-achievement progress, scoped to a single game. Rows are
 * created lazily on first write by the achievement engine. `target` is
 * snapshotted from the code-defined definition so later changes to a target
 * don't retroactively un-unlock players. `unlockedAt` is set the moment
 * `progress >= target`; once set, the engine treats the row as frozen.
 */
export const achievementProgress = sqliteTable(
  'achievement_progress',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    gameId: text('game_id')
      .notNull()
      .references(() => games.id, { onDelete: 'cascade' }),
    gamePlayerId: text('game_player_id')
      .notNull()
      .references(() => gamePlayers.id, { onDelete: 'cascade' }),
    achievementKey: text('achievement_key').notNull(),
    progress: integer('progress').notNull().default(0),
    target: integer('target').notNull(),
    unlockedAt: text('unlocked_at'),
    metadata: text('metadata'),
    createdAt: text('created_at')
      .default(sql`(datetime('now'))`)
      .notNull(),
    updatedAt: text('updated_at')
      .default(sql`(datetime('now'))`)
      .notNull(),
  },
  (t) => [
    unique('uq_achievement_progress_player_key').on(t.gamePlayerId, t.achievementKey),
    index('achievement_progress_game_idx').on(t.gameId),
  ],
);

/**
 * Per-game per-achievement enable/disable override. Absence of a row means
 * use the default (enabled, modulo the global `achievements.disabled`
 * setting and the game-level `achievementsEnabled` flag).
 */
export const gameAchievementOverrides = sqliteTable(
  'game_achievement_overrides',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    gameId: text('game_id')
      .notNull()
      .references(() => games.id, { onDelete: 'cascade' }),
    achievementKey: text('achievement_key').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull(),
    updatedAt: text('updated_at')
      .default(sql`(datetime('now'))`)
      .notNull(),
  },
  (t) => [unique('uq_game_achievement_override').on(t.gameId, t.achievementKey)],
);

/**
 * Per-player aggregate stats used by achievements. 1:1 sidecar to {@link gamePlayers}.
 * Updated synchronously inside the trade and snapshot transactions so a handler
 * reading stats never sees a value behind the canonical writes.
 */
export const gamePlayerStats = sqliteTable('game_player_stats', {
  gamePlayerId: text('game_player_id')
    .primaryKey()
    .references(() => gamePlayers.id, { onDelete: 'cascade' }),

  peakPortfolioValue: real('peak_portfolio_value'),
  peakPortfolioAt: text('peak_portfolio_at'),
  troughPortfolioValue: real('trough_portfolio_value'),
  troughPortfolioAt: text('trough_portfolio_at'),

  bestRank: integer('best_rank'),
  worstRank: integer('worst_rank'),
  lastRank: integer('last_rank'),

  daysAtRankOne: integer('days_at_rank_one').notNull().default(0),
  consecutiveDaysAtRankOne: integer('consecutive_days_at_rank_one').notNull().default(0),
  daysInTopThree: integer('days_in_top_three').notNull().default(0),
  consecutiveDaysAtOrAboveMedian: integer('consecutive_days_at_or_above_median').notNull().default(0),
  consecutiveDaysInLastPlace: integer('consecutive_days_in_last_place').notNull().default(0),
  /** UTC calendar day (`YYYY-MM-DD`) of the most recent snapshot processed by the day-counter rollup. */
  lastDayCounted: text('last_day_counted'),
  /** Rank at the most recent snapshot of `lastDayCounted`; consumed at the next day rollover. */
  lastDayRank: integer('last_day_rank'),
  /**
   * Rank at the final snapshot of the prior UTC day, captured during the
   * rollover branch of `applySnapshotStats`. Lets day-over-day delta
   * achievements (comeback-kid, free-fall) compare today's rank to
   * yesterday's once `lastDayRank` has already been overwritten.
   */
  previousDayRank: integer('previous_day_rank'),

  totalTrades: integer('total_trades').notNull().default(0),
  buyTrades: integer('buy_trades').notNull().default(0),
  sellTrades: integer('sell_trades').notNull().default(0),
  distinctSymbolsTradedEver: integer('distinct_symbols_traded_ever').notNull().default(0),
  totalVolumeTraded: real('total_volume_traded').notNull().default(0),

  realizedPnl: real('realized_pnl').notNull().default(0),
  winningClosedPositions: integer('winning_closed_positions').notNull().default(0),
  losingClosedPositions: integer('losing_closed_positions').notNull().default(0),
  consecutiveWins: integer('consecutive_wins').notNull().default(0),
  bestSinglePnl: real('best_single_pnl'),
  worstSinglePnl: real('worst_single_pnl'),
  bestSinglePnlPct: real('best_single_pnl_pct'),
  worstSinglePnlPct: real('worst_single_pnl_pct'),

  shortestHoldMs: integer('shortest_hold_ms'),
  longestHoldMs: integer('longest_hold_ms'),

  /** UTC calendar day (`YYYY-MM-DD`) the per-day trade counters apply to. Null until first trade. */
  tradesUtcDate: text('trades_utc_date'),
  /** Number of trades executed on `tradesUtcDate`. Resets at UTC day rollover. */
  tradesToday: integer('trades_today').notNull().default(0),
  /** Number of losing closed positions on `tradesUtcDate`. Resets at UTC day rollover. */
  losingSellsToday: integer('losing_sells_today').notNull().default(0),

  updatedAt: text('updated_at')
    .default(sql`(datetime('now'))`)
    .notNull(),
});

/**
 * Per-(gamePlayerId, symbol) high-water marks since the most recent
 * 0→positive open. Maintained by the snapshot pipeline with a
 * skip-when-unchanged write. Consumed by behaviour/P&L achievements
 * that need peak/trough observation while a position is open.
 */
export const positionHighWater = sqliteTable(
  'position_high_water',
  {
    gamePlayerId: text('game_player_id')
      .notNull()
      .references(() => gamePlayers.id, { onDelete: 'cascade' }),
    symbol: text('symbol').notNull(),
    openedAt: text('opened_at').notNull(),
    peakValue: real('peak_value').notNull(),
    peakPnlPct: real('peak_pnl_pct').notNull(),
    troughPnlPct: real('trough_pnl_pct').notNull(),
    updatedAt: text('updated_at')
      .default(sql`(datetime('now'))`)
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.gamePlayerId, t.symbol] })],
);

/**
 * Market-wide Discover lists (top gainers, losers, most active, trending), one
 * row per list per NYSE session. Shared by every game, written by the Discover
 * worker after the close. `items` is a JSON-encoded `DiscoverItem[]`. A list
 * the provider failed to serve has no row, so the worker retries it.
 */
export const discoverMarketMovers = sqliteTable(
  'discover_market_movers',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    /** NYSE session date, `YYYY-MM-DD` in America/New_York. */
    sessionDate: text('session_date').notNull(),
    /** A `MarketMoverKind`. */
    kind: text('kind', { enum: ['gainers', 'losers', 'active', 'trending'] }).notNull(),
    items: text('items').notNull(),
    fetchedAt: text('fetched_at')
      .default(sql`(datetime('now'))`)
      .notNull(),
  },
  (t) => [unique().on(t.sessionDate, t.kind)],
);

/**
 * A game's Discover daily picks for one NYSE session: S&P 500 constituents
 * sampled by the Discover worker, with price and change snapshotted at
 * generation. `items` is a JSON-encoded `DiscoverItem[]`.
 */
export const gameDiscoverPicks = sqliteTable(
  'game_discover_picks',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    gameId: text('game_id')
      .notNull()
      .references(() => games.id, { onDelete: 'cascade' }),
    /** NYSE session date, `YYYY-MM-DD` in America/New_York. */
    sessionDate: text('session_date').notNull(),
    items: text('items').notNull(),
    generatedAt: text('generated_at')
      .default(sql`(datetime('now'))`)
      .notNull(),
  },
  (t) => [unique().on(t.gameId, t.sessionDate)],
);

/**
 * Per-user exceptions to the global limits, set from the admin user page. The
 * value replaces the resolved limit outright: probation and the privileged
 * multiplier do not apply on top of it. Keys are `LimitKey`s; rows for keys
 * since removed from the catalogue are ignored on read.
 */
export const userLimitOverrides = sqliteTable(
  'user_limit_overrides',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    limitKey: text('limit_key').notNull(),
    value: integer('value').notNull(),
    /** Why the override exists, shown in the admin overrides list. */
    note: text('note'),
    /** Admin who last wrote the row. No FK, like `system_settings.updated_by`. */
    updatedBy: text('updated_by'),
    updatedAt: text('updated_at')
      .default(sql`(datetime('now'))`)
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.limitKey] })],
);

/**
 * Hourly request counts per subject (a user, or an IP for unauthenticated calls)
 * per registered route pattern, flushed from the in-memory `UsageTracker` by the
 * usage-rollup worker. Monitoring only; no limit reads it. Timestamps are
 * ISO-8601 UTC text on both dialects so window filters are the same string
 * comparison everywhere. No FK to users: a subject may be an IP.
 */
export const apiUsageHourly = sqliteTable(
  'api_usage_hourly',
  {
    subjectType: text('subject_type', { enum: ['user', 'ip'] }).notNull(),
    subjectId: text('subject_id').notNull(),
    route: text('route').notNull(),
    hourStart: text('hour_start').notNull(),
    count: integer('count').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.subjectType, t.subjectId, t.route, t.hourStart] }),
    index('api_usage_hourly_hour_idx').on(t.hourStart),
  ],
);

/**
 * Hourly count of limit denials per subject per limit key, with the first and
 * last denial in the hour. Aggregated in memory before writing, so a script
 * hammering a limit costs one row update per flush, not one insert per denial.
 */
export const limitDenialsHourly = sqliteTable(
  'limit_denials_hourly',
  {
    subjectType: text('subject_type', { enum: ['user', 'ip'] }).notNull(),
    subjectId: text('subject_id').notNull(),
    limitKey: text('limit_key').notNull(),
    hourStart: text('hour_start').notNull(),
    count: integer('count').notNull(),
    firstAt: text('first_at').notNull(),
    lastAt: text('last_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.subjectType, t.subjectId, t.limitKey, t.hourStart] }),
    index('limit_denials_hourly_hour_idx').on(t.hourStart),
  ],
);

/**
 * Append-only record of every LLM stock-analysis attempt that reached the model.
 * It is both the shared cache (newest `ok` row per symbol, prompt version and
 * configured model) and the quota ledger: a user's `ok` rows count toward their
 * daily allowance, and every row counts toward the global generation ceiling.
 */
export const stockAnalyses = sqliteTable(
  'stock_analyses',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    symbol: text('symbol').notNull(),
    /** The configured `ANALYSIS_MODEL` — the cache key. A router may answer with another model. */
    model: text('model').notNull(),
    /** Model that actually answered, as OpenRouter reported it. Display only. */
    reportedModel: text('reported_model'),
    promptVersion: integer('prompt_version').notNull(),
    status: text('status', { enum: ['ok', 'failed'] }).notNull(),
    errorCode: text('error_code'),
    /** Null after the requester's account is deleted; the row stays valid as shared cache. */
    generatedBy: text('generated_by').references(() => users.id, { onDelete: 'set null' }),
    /** JSON `{ verdict, confidence, summary, bullPoints, bearPoints }`; null when failed. Re-validated on read. */
    result: text('result'),
    priceAtAnalysis: real('price_at_analysis').notNull(),
    promptTokens: integer('prompt_tokens'),
    completionTokens: integer('completion_tokens'),
    durationMs: integer('duration_ms').notNull(),
    createdAt: text('created_at')
      .default(sql`(datetime('now'))`)
      .notNull(),
  },
  (t) => [
    index('stock_analyses_cache_idx').on(t.symbol, t.promptVersion, t.model, t.createdAt),
    index('stock_analyses_user_idx').on(t.generatedBy, t.createdAt),
    index('stock_analyses_created_idx').on(t.createdAt),
  ],
);
