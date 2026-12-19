import {
  pgTable,
  text,
  decimal,
  real,
  integer,
  timestamp,
  pgEnum,
  boolean,
  unique,
  primaryKey,
  index,
  check,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// PostgreSQL enums for status and direction fields; the SQLite schema uses text enums instead.
export const gameStatusEnum = pgEnum('game_status', ['pending', 'active', 'ended']);
export const gameVisibilityEnum = pgEnum('game_visibility', ['public', 'private']);
export const tradeDirectionEnum = pgEnum('trade_direction', ['buy', 'sell']);
export const tradeStatusEnum = pgEnum('trade_status', [
  'pending',
  'working',
  'executed',
  'cancelled',
]);
export const orderTypeEnum = pgEnum('order_type', [
  'market',
  'limit',
  'stop',
  'stop_limit',
  'bracket',
]);
export const timeInForceEnum = pgEnum('time_in_force', ['day', 'gtc']);
export const bracketRoleEnum = pgEnum('bracket_role', ['entry', 'take_profit', 'stop_loss']);

/** Registered platform accounts. One user can participate in many games. */
export const users = pgTable(
  'users',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    username: text('username').notNull().unique(),
    passwordHash: text('password_hash').notNull(),
    /** When true, login is rejected with 403. Set by admins via PATCH /admin/users/:id. */
    disabled: boolean('disabled').notNull().default(false),
    createdAt: timestamp('created_at', { mode: 'string' }).defaultNow().notNull(),
    /** `request.ip` at registration. See the SQLite variant. Personal data — docs/pii-inventory.md. */
    registrationIp: text('registration_ip'),
  },
  (t) => [index('users_registration_ip_created_idx').on(t.registrationIp, t.createdAt)],
);

/**
 * Authorization groups. Currently a single seeded row: `admin`. Membership is
 * tracked in {@link userGroups}. Users with no group have no special privileges.
 */
export const groups = pgTable('groups', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: text('name').notNull().unique(),
  createdAt: timestamp('created_at', { mode: 'string' }).defaultNow().notNull(),
});

/**
 * Join table assigning users to authorization groups. Both sides cascade so
 * deleting a user or a group automatically tidies up memberships.
 */
export const userGroups = pgTable(
  'user_groups',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    groupId: text('group_id')
      .notNull()
      .references(() => groups.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { mode: 'string' }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.groupId] })],
);

/**
 * Append-only audit log for every action performed via the `/admin/*` API.
 * Written inside the same transaction as the action it records — so failed
 * actions leave no log entry, and a logged entry is guaranteed durable.
 *
 * `before`/`after`/`metadata` are JSONB. `targetId` is nullable for
 * system-level actions.
 */
export const adminAuditLog = pgTable('admin_audit_log', {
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
  createdAt: timestamp('created_at', { mode: 'string' }).defaultNow().notNull(),
});

/**
 * Trading tournament instances. `status` is stored here but always recomputed
 * from `startDate`/`endDate` at read time via `GameLifecycle.recomputeStatus`.
 */
export const games = pgTable('games', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: text('name').notNull(),
  startDate: timestamp('start_date', { mode: 'string' }).notNull(),
  endDate: timestamp('end_date', { mode: 'string' }).notNull(),
  startingBalance: decimal('starting_balance', { precision: 15, scale: 2 })
    .notNull()
    .default('100000'),
  allowShortSelling: boolean('allow_short_selling').notNull().default(false),
  allowLimitOrders: boolean('allow_limit_orders').notNull().default(false),
  allowStopOrders: boolean('allow_stop_orders').notNull().default(false),
  allowBracketOrders: boolean('allow_bracket_orders').notNull().default(false),
  allowGTC: boolean('allow_gtc').notNull().default(false),
  /** When false, the achievement engine ignores every event for this game. */
  achievementsEnabled: boolean('achievements_enabled').notNull().default(true),
  /** Public games appear in `GET /games/browse`; private games are reachable only by ID or invite code. */
  visibility: gameVisibilityEnum('visibility').notNull().default('public'),
  /**
   * Short shareable token used by `/join/:code`. Nullable because the column
   * was added to a populated table and migrations are never hand-edited —
   * pre-existing games mint a code on first share.
   */
  inviteCode: text('invite_code').unique(),
  status: gameStatusEnum('status').notNull().default('pending'),
  createdBy: text('created_by')
    .notNull()
    .references(() => users.id, { onDelete: 'restrict' }),
  createdAt: timestamp('created_at', { mode: 'string' }).defaultNow().notNull(),
  /**
   * ISO timestamp set when the portfolio-snapshot worker has compacted this
   * game's `portfolio_snapshots` rows to one-per-player-per-day. Null while
   * the game is active.
   */
  snapshotsCompactedAt: timestamp('snapshots_compacted_at', { mode: 'string' }),
}, (t) => [index('games_created_by_created_at_idx').on(t.createdBy, t.createdAt)]);

/**
 * Join table between users and games. Each row represents one player in one game.
 * `cashBalance` is updated atomically within the trade transaction.
 * The `(gameId, userId)` unique constraint prevents duplicate enrollments.
 */
export const gamePlayers = pgTable(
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
    cashBalance: decimal('cash_balance', { precision: 15, scale: 2 }).notNull(),
    joinedAt: timestamp('joined_at', { mode: 'string' }).defaultNow().notNull(),
    /**
     * High-water mark of the latest `unlocked_at` timestamp this player has
     * acknowledged seeing as a toast. Used by the WS connect-time replay to
     * avoid re-sending unlocks the player has already toasted. Advanced via
     * `POST /api/games/:gameId/players/:gamePlayerId/achievements/ack`.
     */
    lastSeenUnlockAt: timestamp('last_seen_unlock_at', { mode: 'string' }),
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
export const portfolios = pgTable(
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
    avgCostBasis: decimal('avg_cost_basis', { precision: 15, scale: 2 }).notNull(),
    /**
     * ISO 8601 timestamp captured on the buy that transitions quantity from 0 → positive.
     * Unchanged by add-on buys; the row (and column) cease to exist on full close. Used by
     * achievements that measure hold duration of the current position.
     */
    openedAt: timestamp('opened_at', { mode: 'string' }),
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
 * Trade lifecycle record. See the SQLite schema for the full lifecycle
 * description (working/pending → executed | cancelled, with bracket parent/
 * child semantics and TIF-driven expiry).
 */
export const trades = pgTable('trades', {
  id: text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  gamePlayerId: text('game_player_id')
    .notNull()
    .references(() => gamePlayers.id, { onDelete: 'cascade' }),
  symbol: text('symbol').notNull(),
  direction: tradeDirectionEnum('direction').notNull(),
  quantity: integer('quantity').notNull(),
  status: tradeStatusEnum('status').notNull().default('executed'),
  orderType: orderTypeEnum('order_type').notNull().default('market'),
  timeInForce: timeInForceEnum('time_in_force').notNull().default('day'),
  limitPrice: decimal('limit_price', { precision: 15, scale: 4 }),
  stopPrice: decimal('stop_price', { precision: 15, scale: 4 }),
  stopTriggeredAt: timestamp('stop_triggered_at', { mode: 'string' }),
  parentTradeId: text('parent_trade_id'),
  bracketRole: bracketRoleEnum('bracket_role'),
  takeProfitPrice: decimal('take_profit_price', { precision: 15, scale: 4 }),
  stopLossPrice: decimal('stop_loss_price', { precision: 15, scale: 4 }),
  expiresAt: timestamp('expires_at', { mode: 'string' }),
  reservedPrice: decimal('reserved_price', { precision: 15, scale: 4 }),
  reservedCash: decimal('reserved_cash', { precision: 15, scale: 2 }),
  price: decimal('price', { precision: 15, scale: 4 }),
  placedAt: timestamp('placed_at', { mode: 'string' }).defaultNow().notNull(),
  executedAt: timestamp('executed_at', { mode: 'string' }),
  cancelledAt: timestamp('cancelled_at', { mode: 'string' }),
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
export const stockPriceCache = pgTable('stock_price_cache', {
  symbol: text('symbol').primaryKey(),
  price: decimal('price', { precision: 15, scale: 4 }).notNull(),
  change: decimal('change', { precision: 15, scale: 4 }).notNull(),
  changePercent: decimal('change_percent', { precision: 10, scale: 4 }).notNull(),
  volume: integer('volume'),
  open: decimal('open', { precision: 15, scale: 4 }),
  high: decimal('high', { precision: 15, scale: 4 }),
  low: decimal('low', { precision: 15, scale: 4 }),
  /**
   * ISO time `price` last traded upstream; null when the provider did not say.
   * Text, not timestamp: it is compared against session boundaries and must
   * round-trip exactly.
   */
  priceAt: text('price_at'),
  /** Session `price` was printed in (`PriceSession`); null when unknown. */
  priceSession: text('price_session'),
  fetchedAt: timestamp('fetched_at', { mode: 'string' }).defaultNow().notNull(),
});

/**
 * User-owned watchlists. Each user can have multiple lists with distinct names.
 * Watchlists are global to a user (not scoped to a single game).
 */
export const watchlists = pgTable(
  'watchlists',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    createdAt: timestamp('created_at', { mode: 'string' }).defaultNow().notNull(),
  },
  (t) => [unique().on(t.userId, t.name)],
);

/**
 * Symbols on a watchlist. Ordered by `addedAt` for stable display.
 * Cascades on watchlist delete. `(watchlistId, symbol)` is unique so adding
 * an already-present symbol is a no-op. `note` is the user's free-form memo
 * for the symbol and dies with the row when the symbol is removed.
 */
export const watchlistItems = pgTable(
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
    addedAt: timestamp('added_at', { mode: 'string' }).defaultNow().notNull(),
  },
  (t) => [unique().on(t.watchlistId, t.symbol)],
);

/**
 * Server-managed runtime configuration. Mirrors the SQLite variant; stores
 * JSON as text in both dialects so the service layer handles encoding.
 * Phase 2 seeds `ticker_tape_symbols`; phase 4 adds admin editing.
 */
export const systemSettings = pgTable('system_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: timestamp('updated_at', { mode: 'string', withTimezone: true })
    .defaultNow()
    .notNull(),
  /** User id of the most recent writer; null when seeded by the server. */
  updatedBy: text('updated_by'),
});

/**
 * Periodic capture of every player's total portfolio value. See the SQLite
 * variant for the full description. Written by the portfolio-snapshot worker
 * at a fixed interval and on each trade execution. Ended games are compacted
 * to one row per player per day.
 */
export const portfolioSnapshots = pgTable(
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
    capturedAt: timestamp('captured_at', { mode: 'string' }).defaultNow().notNull(),
    totalValue: decimal('total_value', { precision: 15, scale: 2 }).notNull(),
    rank: integer('rank').notNull(),
  },
  (t) => [
    index('portfolio_snapshots_game_time_idx').on(t.gameId, t.capturedAt),
    index('portfolio_snapshots_player_time_idx').on(t.gamePlayerId, t.capturedAt),
  ],
);

/**
 * Per-player per-achievement progress, scoped to a single game. Mirrors the
 * SQLite variant. Rows are created lazily by the achievement engine. `target`
 * is snapshotted from the code definition; `unlockedAt` freezes the row once
 * `progress >= target`.
 */
export const achievementProgress = pgTable(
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
    unlockedAt: timestamp('unlocked_at', { mode: 'string' }),
    metadata: text('metadata'),
    createdAt: timestamp('created_at', { mode: 'string' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { mode: 'string' }).defaultNow().notNull(),
  },
  (t) => [
    unique('uq_achievement_progress_player_key').on(t.gamePlayerId, t.achievementKey),
    index('achievement_progress_game_idx').on(t.gameId),
  ],
);

/**
 * Per-game per-achievement enable/disable override. Absence = use default.
 */
export const gameAchievementOverrides = pgTable(
  'game_achievement_overrides',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    gameId: text('game_id')
      .notNull()
      .references(() => games.id, { onDelete: 'cascade' }),
    achievementKey: text('achievement_key').notNull(),
    enabled: boolean('enabled').notNull(),
    updatedAt: timestamp('updated_at', { mode: 'string' }).defaultNow().notNull(),
  },
  (t) => [unique('uq_game_achievement_override').on(t.gameId, t.achievementKey)],
);

/**
 * Per-player aggregate stats used by achievements. 1:1 sidecar to {@link gamePlayers}.
 * Updated synchronously inside the trade and snapshot transactions so a handler
 * reading stats never sees a value behind the canonical writes.
 */
export const gamePlayerStats = pgTable('game_player_stats', {
  gamePlayerId: text('game_player_id')
    .primaryKey()
    .references(() => gamePlayers.id, { onDelete: 'cascade' }),

  peakPortfolioValue: decimal('peak_portfolio_value', { precision: 15, scale: 2 }),
  peakPortfolioAt: timestamp('peak_portfolio_at', { mode: 'string' }),
  troughPortfolioValue: decimal('trough_portfolio_value', { precision: 15, scale: 2 }),
  troughPortfolioAt: timestamp('trough_portfolio_at', { mode: 'string' }),

  bestRank: integer('best_rank'),
  worstRank: integer('worst_rank'),
  lastRank: integer('last_rank'),

  daysAtRankOne: integer('days_at_rank_one').notNull().default(0),
  consecutiveDaysAtRankOne: integer('consecutive_days_at_rank_one').notNull().default(0),
  daysInTopThree: integer('days_in_top_three').notNull().default(0),
  consecutiveDaysAtOrAboveMedian: integer('consecutive_days_at_or_above_median')
    .notNull()
    .default(0),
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
  totalVolumeTraded: decimal('total_volume_traded', { precision: 18, scale: 2 })
    .notNull()
    .default('0'),

  realizedPnl: decimal('realized_pnl', { precision: 15, scale: 2 }).notNull().default('0'),
  winningClosedPositions: integer('winning_closed_positions').notNull().default(0),
  losingClosedPositions: integer('losing_closed_positions').notNull().default(0),
  consecutiveWins: integer('consecutive_wins').notNull().default(0),
  bestSinglePnl: decimal('best_single_pnl', { precision: 15, scale: 2 }),
  worstSinglePnl: decimal('worst_single_pnl', { precision: 15, scale: 2 }),
  /** Fraction of cost basis, e.g. 0.5 = +50%. */
  bestSinglePnlPct: decimal('best_single_pnl_pct', { precision: 12, scale: 6 }),
  /** Fraction of cost basis, e.g. -0.9 = -90%. */
  worstSinglePnlPct: decimal('worst_single_pnl_pct', { precision: 12, scale: 6 }),

  shortestHoldMs: integer('shortest_hold_ms'),
  longestHoldMs: integer('longest_hold_ms'),

  /** UTC calendar day (`YYYY-MM-DD`) the per-day trade counters apply to. Null until first trade. */
  tradesUtcDate: text('trades_utc_date'),
  /** Number of trades executed on `tradesUtcDate`. Resets at UTC day rollover. */
  tradesToday: integer('trades_today').notNull().default(0),
  /** Number of losing closed positions on `tradesUtcDate`. Resets at UTC day rollover. */
  losingSellsToday: integer('losing_sells_today').notNull().default(0),

  updatedAt: timestamp('updated_at', { mode: 'string' }).defaultNow().notNull(),
});

/**
 * Per-(gamePlayerId, symbol) high-water marks since the most recent
 * 0→positive open. Maintained by the snapshot pipeline with a
 * skip-when-unchanged write. Consumed by behaviour/P&L achievements
 * that need peak/trough observation while a position is open.
 */
export const positionHighWater = pgTable(
  'position_high_water',
  {
    gamePlayerId: text('game_player_id')
      .notNull()
      .references(() => gamePlayers.id, { onDelete: 'cascade' }),
    symbol: text('symbol').notNull(),
    openedAt: timestamp('opened_at', { mode: 'string' }).notNull(),
    peakValue: real('peak_value').notNull(),
    peakPnlPct: real('peak_pnl_pct').notNull(),
    troughPnlPct: real('trough_pnl_pct').notNull(),
    updatedAt: timestamp('updated_at', { mode: 'string' }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.gamePlayerId, t.symbol] })],
);

/**
 * Market-wide Discover lists, one row per list per NYSE session. Mirrors the
 * SQLite variant; `items` is JSON-encoded text in both dialects so the service
 * code stays dialect-neutral.
 */
export const discoverMarketMovers = pgTable(
  'discover_market_movers',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    sessionDate: text('session_date').notNull(),
    kind: text('kind', { enum: ['gainers', 'losers', 'active', 'trending'] }).notNull(),
    items: text('items').notNull(),
    fetchedAt: timestamp('fetched_at', { mode: 'string', withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [unique().on(t.sessionDate, t.kind)],
);

/**
 * A game's Discover daily picks for one NYSE session. Mirrors the SQLite
 * variant; `items` is JSON-encoded text.
 */
export const gameDiscoverPicks = pgTable(
  'game_discover_picks',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    gameId: text('game_id')
      .notNull()
      .references(() => games.id, { onDelete: 'cascade' }),
    sessionDate: text('session_date').notNull(),
    items: text('items').notNull(),
    generatedAt: timestamp('generated_at', { mode: 'string', withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [unique().on(t.gameId, t.sessionDate)],
);

/** Per-user exceptions to the global limits. See the SQLite variant. */
export const userLimitOverrides = pgTable(
  'user_limit_overrides',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    limitKey: text('limit_key').notNull(),
    value: integer('value').notNull(),
    note: text('note'),
    updatedBy: text('updated_by'),
    updatedAt: timestamp('updated_at', { mode: 'string', withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.limitKey] })],
);

/**
 * Hourly request counts per subject per route. Mirrors the SQLite variant;
 * timestamps are deliberately ISO text here too so window filters are identical.
 */
export const apiUsageHourly = pgTable(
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

/** Hourly limit denials per subject per limit key. Mirrors the SQLite variant. */
export const limitDenialsHourly = pgTable(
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

/** LLM stock-analysis attempts: shared cache and quota ledger. Mirrors the SQLite variant. */
export const stockAnalyses = pgTable(
  'stock_analyses',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    symbol: text('symbol').notNull(),
    model: text('model').notNull(),
    reportedModel: text('reported_model'),
    promptVersion: integer('prompt_version').notNull(),
    status: text('status', { enum: ['ok', 'failed'] }).notNull(),
    errorCode: text('error_code'),
    generatedBy: text('generated_by').references(() => users.id, { onDelete: 'set null' }),
    result: text('result'),
    priceAtAnalysis: real('price_at_analysis').notNull(),
    promptTokens: integer('prompt_tokens'),
    completionTokens: integer('completion_tokens'),
    durationMs: integer('duration_ms').notNull(),
    createdAt: timestamp('created_at', { mode: 'string' }).defaultNow().notNull(),
  },
  (t) => [
    index('stock_analyses_cache_idx').on(t.symbol, t.promptVersion, t.model, t.createdAt),
    index('stock_analyses_user_idx').on(t.generatedBy, t.createdAt),
    index('stock_analyses_created_idx').on(t.createdAt),
  ],
);
