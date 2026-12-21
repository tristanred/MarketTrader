# MarketTrader — Evolving Design Document

This document describes the current design intent for MarketTrader. It is updated as features are designed or changed. For the full initial spec, see `docs/superpowers/specs/2026-05-08-markettrader-design.md`. For the rationale behind technology choices, see `docs/technical-decisions.md`.

---

## Product Vision

MarketTrader lets groups of friends run virtual stock trading tournaments. Players join a time-bounded "game", start with the same virtual cash, and compete to build the most valuable portfolio by trading real stocks at real market prices. A live leaderboard tracks rankings throughout the game.

Target audience: small friend groups (2–20 players), casual investors, people learning markets in a low-stakes way.

---

## Core User Flows

### 1. Register and log in
User picks a username and password. JWT token returned. No email required (MVP).

A signed-out visitor who asks for a protected page is sent to log in and, once signed in or
registered, lands on the page they asked for (`returnPathFrom` in `frontend/src/lib/returnPath.ts`).
This is what lets an invite link work for someone who is not signed in yet.

### 2. Create a game
- Set a name, start date, end date, and starting balance (e.g. $100,000)
- The end date must be in the future (`POST /games` answers 400 otherwise; the create-game form says "End must be in the future" before sending). A start date in the past is accepted and the game starts at once, which is how "start now" works
- Game status: `pending` until start date, `active` during the trading window, `ended` after end date. The status is derived from the dates and written by `GameLifecycle` (`services/game-lifecycle.ts`) whenever something observes the game: a request that reports or checks it, or the pending-orders worker's sweep on every tick
- While `pending`, members can open the game page to research symbols and see who has joined. It shows when the game starts with a countdown, the status strip reads NOT STARTED rather than a day count, and the Buy/Sell buttons stay disabled. The page polls `GET /games/:id`, and re-reads it when the tab regains focus, and unlocks by itself when the server reports `active`; the server still refuses early trades with `GAME_NOT_ACTIVE`
- Choose public (listed for everyone) or private (invite-only); public is the default
- Share the invite link from the game info modal

### 3. Join a game
- Public games are listed for every signed-in user under "Open games" and can be joined with one click
- Anyone with an invite code can enter it under "Join with code" in the games-list menu instead of following the link. The dialog takes a bare code (case, spaces and dashes don't matter) or a pasted `/join/:code` link, then opens the same `/join/:code` page so the game is shown before the viewer joins. Nothing is joined from the dialog itself
- Public games can also be joined directly by raw ID; private games require the current invite code (validated server-side on join, not just at lookup) — a public listing seen before the game went private does not grant access
- Balance starts fresh even if the game has been running
- Joining is rejected once the game has ended (409). Join brings the status up to date first, so a game whose end date has just passed is refused even if nothing had marked it ended yet. Per-user seat quotas run after every refusal the game itself gives, just before the seat insert

### 4. Trade
- Search for a stock or ETF ticker (e.g. "AAPL", "QQQ"). Yahoo search keeps quote types `EQUITY` and `ETF` only (mutual funds price once a day at NAV, indices are not tradable, crypto trades outside market hours), and the dropdowns mark ETF rows with an ETF badge (`assetType` on `StockSearchResult`). Discover movers stay equities only
- Enter quantity, choose Buy or Sell
- Server fetches current price, validates (enough cash to buy, enough shares to sell), executes immediately
- Balance and portfolio updated atomically

**The order ticket** (`frontend/src/lib/orderTicket.ts`, no React) holds the trade dialog's rules;
`TradeOrderDialog` only renders what it returns. It takes the position view's `MarketPrice | null`
and the shares no open sell holds, and decides Max, Total, the dollar Amount, the allocation bar,
which price fields are valid, and the request body. A buy is sized and priced at the price the
server reserves cash at; a sell, which holds shares rather than cash, is estimated at the price it
fills at or better:

| Order | Price a buy is sized at | A sell is estimated at | A sell is capped by |
|---|---|---|---|
| Market (filled now, or queued while closed) | the quote | the quote | shares owned − shares in open sells |
| Limit, stop-limit | the limit | the limit | the same |
| Stop | the stop | the quote (it sells at the market once triggered) | the same |
| Bracket | the entry limit, or the quote for a market entry | the same as a buy | the same |

With no market price, an order whose price column reads "the quote" has nothing to be sized or
estimated from: a market buy or market-entry bracket buy offers Max 0 and cannot be submitted, a
market-entry bracket sell cannot be submitted (its exits have nothing to be judged against), and
a market sell is still sized from its shares but shows no figure, and a stop or stop-limit is
sized (a buy at the price typed, a sell from its shares) but cannot be submitted: its stop has
nothing to be judged against (below). A limit order and a limit-entry bracket are
sized, totalled and submittable from the price the player typed, exactly as with a quote, since the
server reserves them there without one; only what needs the market price is withheld — the
positions' Value, the allocation bar and the distance of a typed price from the last price. A cost
basis is never used in place of the quote. The dialog's REST quote query is skipped only while the
game socket is live and has ticked the symbol; in any other socket state it polls, so a tick kept
through a reconnect can be replaced. Max is
the largest quantity the server's own `price × quantity > cash` test accepts, in the same
floating-point arithmetic. `packages/shared/fixtures/order-reservation-cases.json` is one table
read by a server route test and the ticket's test, so a change to what the server reserves fails
one of them until the table and the ticket follow. Field errors name the rule broken. A bracket's
exits are judged against its entry — the entry limit, or for a market entry the quote it is placed
at: take profit above the entry and stop loss below it on a buy, the reverse on a sell, so neither
exit fires the moment the entry fills. The server refuses a breach with 400 when the entry limit is
in the request (the route's Zod schema) and 422 `INVALID_ORDER` against the quote
(`validateWorkingOrderShape`), and refuses a market-entry bracket it cannot quote; the same file's
`bracketExits` table holds both sides to that rule. A stop or stop-limit's stop is judged against
the quote in the same way: a buy stop must be above it and a sell stop below it. One at or past the
quote is already crossed, so the next sweep would fire it as a market order at a price the player
did not choose (a buy could then be cancelled for insufficient funds). The ticket flags the field
and starts a new stop 5% past the quote on the side it may rest; the server refuses with 422
`INVALID_ORDER` (`stopPriceIssue` in `services/working-order.ts`), and refuses a stop it cannot
quote. The `stopPrices` table holds both sides to it. A plain limit order is not judged this way:
one already through the market fills on the next sweep at the quote, which is at its limit or
better. A market order is
sent without a term. The confirmation is built from the response alone: a fill at the price and
quantity the server filled, a resting order at the prices it stored, a queued order with the cash
it held.

### 5. Monitor portfolio
- View current holdings with unrealized P&L; a holding whose price cannot be fetched is shown at cost, with no price and no P&L (see *Pricing a holding*)
- View trade history
- See leaderboard ranking in real-time

### 6. Game ends
- Status flips to `ended` at `endDate`, at the latest on the next pending-orders tick (`PENDING_ORDERS_TICK_MS`), even if nobody opens the game
- Orders still open are cancelled (`GAME_ENDED`) and their cash and shares released, first in the finale and then, for any it missed, by every pending-orders tick (see *Open orders*)
- The finale runs once, in whichever caller wins the guarded status write: the open-order cancel, a final portfolio snapshot, the final ranking, the day-counter flush, then `game.ended` (which awards the end-of-game achievements). It runs after the write commits, so it is at-most-once: a crash in between loses it, and nothing re-runs it
- Final leaderboard snapshot is preserved
- No more trades accepted
- `ended` is final. An admin can end a game early (`POST /admin/games/:id/status` with `ended`), which runs the same finale. Leaving `ended` is refused with 409 `game_ended`; forcing `pending` or `active` against what the dates say is refused with 409 `status_contradicts_dates` (edit the dates instead). An admin date edit that puts the end in the past ends the game at once, with its finale. `POST /admin/games/:id/reset` wipes trading but leaves the status and the finale's rows (snapshots, stats, achievements), so it does not reopen an ended game
- The game page says so: a banner with a link to the final standings, `ENDED` in the status
  strip, and no trade buttons (arena or quote window). An order sent from a page that was opened
  before the end is refused by the server with `GAME_NOT_ACTIVE`.

---

## Entities (current version: MVP)

See the spec for full schema. Summary:

| Entity | Purpose |
|---|---|
| `User` | Account (username + password) |
| `Game` | A tournament with rules (dates, starting balance, discoverability) |
| `GamePlayer` | A user's participation in a game + their cash balance |
| `Portfolio` | Current stock holdings per player per game: shares owned, and how many of them open sell orders hold (see *Holdings and open sell orders*) |
| `Trade` | Immutable log of every buy/sell executed |
| `StockPriceCache` | Short-lived cache of fetched stock prices |
| `Watchlist` / `WatchlistItem` | User-owned symbol lists, global to the user rather than scoped to a game |
| `DiscoverMarketMovers` | One market-wide Discover list (gainers, losers, most active, trending) per NYSE session, shared by every game |
| `GameDiscoverPicks` | A game's 20 Discover daily picks for one NYSE session |
| `StockAnalysis` | One LLM stock-analysis attempt (`stock_analyses`): the shared per-symbol cache and the per-user quota ledger in one append-only table |

`Game` carries two discoverability fields:

- `visibility` — `public` | `private`. Public games appear in `GET /games/browse`. Defaults to `public`; games created before this field existed were adopted as public.
- `inviteCode` — short share token behind `/join/:code`. Nullable: pre-existing games mint one on first share. Only ever returned to members; `GET /games/browse` omits it.

### Holdings and open sell orders

A `portfolios` row is one position: `quantity` is every share the player **owns**,
`reserved_quantity` is how many of them open sell orders hold. Placing a sell that
rests — a working limit/stop sell, a market-closed (`pending`) sell, a short
bracket's sell entry — does not move shares anywhere; it raises
`reserved_quantity`. Only `quantity − reserved_quantity` can be sold or committed
to another order.

- **Invariant.** `reserved_quantity` equals the summed quantity of the player's
  open (`pending` / `working`) sells on that symbol for which
  `holdsOwnReservation` is true (a bracket's take-profit and stop-loss legs
  reserve nothing: they sell whatever is available when they trigger). The
  table carries `CHECK (0 ≤ reserved_quantity ≤ quantity)`; `findReservationDrift`
  (`services/order-reservation.ts`) checks the equality, and the server suite
  asserts it after every order test.
- **One writer.** Every insert, update and delete on `portfolios` is in
  `services/holdings.ts` (`reserveShares`, `releaseShares`,
  `removeReservedShares`, `removeAvailableShares`, `addShares`, `wipeHoldings`,
  `repriceBuyInHolding`), as guarded writes inside the caller's transaction. A row is deleted
  only there, when `quantity` reaches 0, together with the position's
  `position_high_water` marks.
- **Fills.** A sell reads cost basis and open date from the row its own write
  updated, so every sell — immediate, stop, limit, pending or bracket leg —
  records realized P&L, hold duration, close stats and `position.closed`.
  Market-closed orders settle through the same `fillOpenOrder` path as triggers
  and admin force-executes.
- **A broken reservation is an error, not a repair.** When a fill or cancel
  finds the holding does not reserve what its still-open order says, it throws
  `HoldingInvariantError`; nothing is clamped or re-created. The worker loops
  isolate it per order, log it at error level and leave the order open.
- **Admin edits respect the reservation.** Removing shares, wiping holdings and
  reversing a buy are refused with 409 `shares_reserved` while open orders hold
  the shares; cancel the orders first. Reversing a sell that had closed the
  position re-opens it at the sale price, because a trade row does not record
  what the shares it sold had cost.
- **API.** Each holding in `PlayerPortfolio` (`packages/shared`) carries
  `reservedQuantity`; `reservedCash` is the cash open buys hold.

Orders placed before this model (v1.5.0) had their shares taken out of
`portfolios`. `backfillReservedQuantity` (`db/backfill-reserved-quantity.ts`)
puts them back once, from the player's executed trades, and records that it ran
in `system_settings` (`data_migration.reserved_quantity`). See ADR-020 and
`docs/deployment.md` → *Releases that convert data*. Sells that filled from an
order before v1.5.0 keep the zero realized P&L they were recorded with.

### Cash and what an open order holds

`game_players.cash_balance` is the cash a player can spend now. ADR-022 gives it
one writer, `services/cash.ts`, as ADR-020 does for holdings:

- **Relative, guarded writes.** `debitCash` takes an amount only where the
  balance still covers it (`INSUFFICIENT_FUNDS` otherwise; a player that does
  not exist is a plain error, never a shortage), `creditCash` adds one; both run
  inside the caller's transaction. The absolute writes are `resetGameCash`
  (`GameLifecycle.reset`, which deletes the players' trades and holdings in the
  same transaction) and `setCashBalance` (the admin's chosen balance; `null`
  when the player is gone, including deleted between its read and its write).
  A seat's starting balance is part of the insert that creates it.
- **What an open order holds** moves through `services/order-reservation.ts`. A
  resting buy takes its `reservedCash` out of the balance at placement, a resting
  sell raises the holding's `reserved_quantity`; a bracket's take-profit and
  stop-loss legs take nothing. `reserveForOrder` runs right after the order's
  insert, on the row it returned, so it debits the stored figure (rounded to the
  cent on Postgres) that `releaseOrderHold` refunds on cancel or expiry and
  `settleFill` consumes on a fill: a buy pays `quantity × price` less what its
  order reserved, so a fill below the reserved price refunds the difference.
  A reserving buy with no `reservedCash` to take or give back throws
  `CashHoldInvariantError`, as a holding that does not carry a sell's
  reservation throws `HoldingInvariantError`: reported, never repaired.
- **Lock order.** Placement, cancel, expiry, fills, the admin trade edits and
  `GameLifecycle.reset` take the cash row, then the holding, then the existing
  `trades` row being flipped, edited or deleted. Reset writes the cash first,
  then deletes the holdings and the trades, so on Postgres a reset racing a fill
  waits for it instead of deadlocking.
- **Test invariant.** `expectCashInvariant` replays a player's balance from the
  starting cash, executed trades and open buys after the order and admin tests.

**Admin trade edits.** `POST /admin/trades/:id/reverse` undoes an executed
trade's cash and shares (`reverseFill`); `PATCH /admin/trades/:id/price` moves
cash by the price difference and, for a buy, re-derives the holding's average
cost by replaying the position's executed trades at the new price. Both read
the balance and holding inside their transaction and are guarded on the trade's
status and price, so a reversal and an edit that race cannot both apply: the
loser answers 409 `race_lost`. A buy edit on a holding that is not what its
trades replay to (an admin share grant or removal, or a cost basis from before
v1.5.0) is refused with 409 `holding_history_mismatch`. Statistics and
achievements are not re-derived, nor is the average after a reversal (*Known
Gaps*). Once committed, these edits — and the admin cash and holdings edits, a
game reset and a player's removal — send the player concerned `portfolio_changed`
and the game a fresh `leaderboard_update` (*Real-Time Behavior*). A removed
player's sockets for the game are then closed with 1008, as the revalidation
sweep would close them, before that leaderboard goes out.

### Open orders

An order that does not fill at once is a `trades` row in one of two open
statuses: `working` (limit, stop, stop-limit and bracket orders, placed by
`services/working-order.ts`) or `pending` (a market order placed while the
market is closed, placed by `services/pending-trade.ts`). "Open" is defined once,
`orderIsOpen` in `services/open-order.ts`. Everything after placement is one
module, `services/order-lifecycle.ts`, for both statuses:

- **Cancel.** `cancelOpenOrder` gives back what the order holds
  (`releaseOrderHold`) and flips it in one transaction, guarded on the row still
  being open; a bracket entry takes its legs with it (`PARENT_CANCELLED`). A
  cancel and a fill that race are both guarded flips: whichever commits second
  rolls back, so nothing is released or paid twice. Both player routes —
  `DELETE /games/:id/trades/:tradeId` and `DELETE /games/:id/trades/pending/:id`
  — cancel any open order of the caller's, whichever status it is in; each keeps
  its own 404 body, and they share one `orderCancels` budget. The admin cancel and
  bulk cancel go through the same function.
- **Sweep.** Each pending-orders tick, while the market is open,
  `sweepOpenOrders` fills every open order of a game that is `active` and before
  its end date: pending orders first, at the current quote, then working orders
  whose trigger is met (a bracket leg once its entry has filled). Every fill goes
  through `fillOpenOrder`, and filling a bracket leg cancels its sibling in the
  same transaction (`OCO_SIBLING_FILLED`) — for an admin force-execute as for the
  worker. An order the player can no longer cover is cancelled
  (`INSUFFICIENT_FUNDS_AT_SETTLE` / `_AT_FILL`, `INSUFFICIENT_SHARES_AT_…`); any
  other failure is reported and the order stays open for the next tick. Quotes
  come through the batch `getQuotes` path, at most `PRICE_POLLER_MAX_SYMBOLS`
  symbols per tick; past that, a rotation takes the rest on the following ticks.
- **Expiry.** `expireDayOrders` cancels every open order past its `expiresAt`
  (`TIF_EXPIRED`), market open or not.
- **Game end.** An ended game holds no open orders: `GameLifecycle.finish`
  cancels them (`GAME_ENDED`) before the final snapshot, and each tick cancels any
  that are still open in an ended game, so a failed or skipped finale, and games
  that ended before this rule, are cleaned up within a tick.
- **Market status unknown means closed**, on the trade route as in the worker.
  In `pending` market-hours mode an order placed while the status cannot be read
  is queued (202 with the pending order) and settles at the next confirmed open;
  in `disabled` mode it is refused (409 `MARKET_CLOSED`).
- **Admin force-execute** (`POST /admin/trades/:id/force-execute`) fills an open
  order now, at the quote or an override price, through `fillOpenOrder`. It is
  refused with 409 `game_not_active` when the game's dates say it is not running,
  and with 409 `bracket_entry_not_filled` for a take-profit or stop-loss leg
  whose entry has not filled — checked before the quote and again inside the
  fill's transaction, which also writes the audit row. The admin cancel writes
  its audit row in the cancel's transaction too, so neither change commits
  without its record. A fill the player cannot cover (or an order no longer
  open) is 409 `execute_failed` with the fill's own message; a failed audit
  write, on either action, is a server fault: 500, with no internal message in
  the body (the app's error handler answers every 5xx that way).

### Pricing a holding

A position always has a carrying value, but a number is only called a price if
it is one. `loadPlayerPortfolio` (`services/portfolio.ts`) quotes every held
symbol and gives each `EnrichedHolding` a `priceStatus`:

- **`live`** — a fresh quote.
- **`delayed`** — `CachedProvider` served a recent cached quote because the
  upstream is rate-limiting (`StockQuote.stale`). A real market price: it values
  the holding and its P&L, and the UI labels it "Delayed".
- **`unavailable`** — the quote failed with a `StockProviderError`. The holding
  is carried at its average cost (`currentPrice = avgCostBasis`, `marketValue =
  quantity × avgCostBasis`, P&L 0) so `totalValue` does not collapse, but that
  figure is not a price. The UI shows "—" and "No quote" where the price would
  be, marks the value "at cost", shows P&L as "—", and adds a note under any
  total that carries such a holding. Nothing sizes, estimates or caps an order
  from it. Any error other than `StockProviderError` propagates.

Both portfolio reads declare `playerPortfolioSchema` (`routes/_common-schemas.ts`)
as their response schema, so the field and its meaning are in the OpenAPI
contract.

**The position view** (`frontend/src/lib/positionView.ts`, hook
`hooks/usePositionView.ts`) is the one place the frontend joins a holding with
prices. Of the market-price sources — the symbol's live WebSocket tick, the REST
quote, REST details and the holding's server price — the one this browser
observed most recently wins: a tick's time is when `liveStore` applied the
frame (`observedAt`), a query's is its `dataUpdatedAt` (the portfolio query's
for the holding's server price), and server timestamps are never compared with
client ones. Ties, and sources passed without a time (which count as oldest),
fall back to the order tick, quote, details, server price. This matters while
the game socket is down: the store keeps its last tick through a reconnect, and
a quote or portfolio refetched since then must not lose to it, so the holdings
rail, the portfolio total and the quote strip agree. While the socket is live, a
portfolio refetched after a tick (after a trade, say) prices the holding until
the next tick, a few seconds at most. The holding's server price takes part only
when the server quoted it (`priceStatus` `live` or `delayed`); a holding carried
at cost is never a price, however recent. Each source carries its own staleness,
so `delayed` follows whichever won. The result is a
`MarketPrice | null` and a `Position` that is either `valuedAt: 'market'` (with
P&L) or `valuedAt: 'cost'` (P&L `null`), so a caller cannot trade on a carrying
value without a type error or an explicit null check.
The holdings rail, the arena quote strip and portfolio total, the quote window,
the trade dialog and the admin portfolio view all read prices through it.

The leaderboard, portfolio snapshots and the final ranking value holdings from
`stock_price_cache` instead, with their own silent cost-basis fallback (see
*Known Gaps*).

### Watchlist symbol notes

Each `WatchlistItem` carries a nullable `note` — the user's free-form memo for
that symbol, written from a floating editor beside the ticker in the arena's
watchlist panel.

- `PATCH /watchlists/:id/items/:symbol` sets it; a blank or whitespace-only body
  clears it, so there is no separate delete verb. A symbol that is not on the
  list answers 404 rather than creating one.
- Capped at 1000 characters by the route's Zod schema, deliberately *not* by a
  `WATCHLIST_MAX_*` env var — those exist to bound the price poller's per-tick
  symbol set, and a note adds no symbols.
- `Watchlist.notes` in `packages/shared` is a sparse `Record<string, string>`
  and is omitted entirely when no symbol on the list carries one, so the common
  case costs nothing on `GET /watchlists`.
- Notes die with their row: removing a symbol from the list drops its note, and
  re-adding the symbol starts blank.
- The editor autosaves — 700 ms after typing stops, and again on close. There
  is no save control, so closing or dismissing never discards an edit. A write
  that fails on close has no status strip left to report into, so it raises a
  toast and keeps the unsaved text in the box; reopening the note restores that
  text and the debounce retries on its own.
- It resizes from any of its four corners, each holding the opposite edges
  still. The right-hand rail leaves no room to grow eastward, so the west
  corners are the ones that matter; the east ones stop at the viewport margin
  rather than sliding the note out from under the cursor.
- Corner drags move the note through Radix's `alignOffset`/`sideOffset` rather
  than a CSS transform. A transform would move it without Radix knowing, and its
  collision handling would measure the stale position and shove the note back
  mid-drag.
- Its dragged size is remembered across every note in `localStorage`
  (`mt:note-size`), clamped to the viewport on read so a size stored on a wide
  monitor cannot open off-screen on a phone. Where it was dragged *to* is not
  remembered — each note re-anchors to its own row.

### Discover

A per-game page (`/games/:gameId/discover`) of stocks to consider trading, so
players look past the handful of tickers they already know. Reached from a
Discover link in the top nav on game pages and from a three-row teaser panel in
the arena's right rail. Full design: `docs/superpowers/specs/2026-10-07-discover-design.md`.

- Two kinds of content. **Daily picks** are 20 S&P 500 constituents sampled per
  game per session, seeded by `gameId:sessionDate` so each game gets its own
  draw (`services/discover/picks.ts`). **Market movers** are four lists of 5
  (top gainers, top losers, most active, trending) from the provider's optional
  `getMarketMovers`; they describe the whole market, so they are stored once per
  session and shared by every game. Alpaca has no implementation, so its games
  show daily picks only.
- A list is keyed on the **last completed** NYSE session
  (`lastCompletedTradingSession`), so it rolls over after the 16:00 ET close and
  holds through the next trading day, weekends and holidays included.
- Only the Discover worker (`workers/discover.ts`, every
  `DISCOVER_REFRESH_INTERVAL_MS`, first tick at boot) produces lists.
  `GET /games/:id/discover` reads stored rows and never calls the provider; it
  answers `preparing` until the worker has run for a new game, and `ended` once
  the game is over (404 for non-members, like every game route).
- Movers are fetched only while no regular session is open: Yahoo's screeners
  describe the day in progress, which would otherwise be stored as the previous
  close. Each list is fetched on its own, and a failed or empty one leaves no
  row, so a later tick retries it rather than locking in a gap for the day.
- Prices are a snapshot taken at generation, not live — the page says when. If
  the batch quote fails outright (a cold cache under a 429), picks are stored
  without prices so the page still works, and later ticks re-quote that row in
  place. A row with only *some* prices missing is left alone: that is usually a
  delisted symbol, which no retry fixes.
  Discover symbols never join the price poller or the game socket, so the
  feature adds nothing to the poller's per-tick symbol set.
- Rows older than 14 sessions' worth of days are pruned by the same worker.

### Stock analysis

An **Analyze** button on the quote view (the symbol page and the in-game quote
dialog) asks an LLM, through OpenRouter and from the server only, for a
position-independent **BUY / HOLD / SELL** verdict with a confidence, a summary,
and bull and bear points. The prompt carries no player data, so one result
serves every user. The feature is off unless `OPENROUTER_API_KEY` is set: the
POST answers 503 `ANALYSIS_DISABLED`, the status reports `enabled: false`, and
the button is hidden. Full design: `docs/superpowers/specs/2026-10-17-stock-analysis-design.md`;
decision record: ADR-019.

- **One table, `stock_analyses`**, with one append-only row per attempt that
  reached the model (`status` `ok` | `failed`). It is both the cache and the
  quota ledger, and quotas count its rows:
  - **Cache hit:** the newest `ok` row for (`symbol`, `prompt_version`,
    configured `model`) within `ANALYSIS_CACHE_TTL_MS` (default 1 day). The key
    uses the configured `ANALYSIS_MODEL`, because `openrouter/free` answers with
    a different backing model per call. `reported_model` is for display only.
    Changing the model or bumping `PROMPT_VERSION` starts a fresh cache.
  - **User quota** (`stockAnalyses`, `LIMIT_STOCK_ANALYSES_PER_DAY`): the
    user's `ok` rows in the last 24 h. Failures, cache hits and joining another
    user's generation are free.
  - **Global ceiling** (`ANALYSIS_MAX_GENERATIONS_PER_DAY`, default 50): every
    row, `ok` or `failed`, in the last 24 h, plus generations in flight. It is
    not a `LIMIT_*` key and does not go through the resolver, so it binds admins,
    overrides and `LIMITS_ENABLED=false`, and the privileged multiplier does not
    raise it.
  - `generated_by` is set to NULL when the account is deleted; the row stays as
    shared cache. The hourly `stock-analysis-prune` worker deletes rows older
    than `max(ANALYSIS_RETENTION_DAYS, cache TTL, 24 h)`.
- **Endpoints** (both authenticated; types in `packages/shared/src/types/stock-analysis.ts`):

  | Route | Returns |
  |---|---|
  | `GET /stocks/:symbol/analysis/status` | `StockAnalysisStatus`: `enabled`, `available` + `retryAt` (breaker open or ceiling reached), `cached` (viewing it is free), `generating`, `lastFailure`, and the caller's `usage`. Never generates. |
  | `POST /stocks/:symbol/analysis` | 200 `StockAnalysisResponse` (`source`: `cache` / `shared` / `generated`) · 202 `{ status: 'generating', usage }` · 404 unknown symbol · 409 `ANALYSIS_IN_PROGRESS` · 429 `LIMIT_EXCEEDED` (with `Retry-After`) · 429 stock-provider `RATE_LIMITED` · 502 `ANALYSIS_FAILED` · 503 `ANALYSIS_DISABLED` / `ANALYSIS_UNAVAILABLE` / `ANALYSIS_CAPACITY` (with `Retry-After` when known) · 504 `ANALYSIS_TIMEOUT` |

  The POST also has a per-IP `withPrivilegedIp` cap of 20/min, as a second
  layer under the quota.
- **Flow of a POST** (`services/stock-analysis/service.ts`):
  1. Fetch the quote, which validates the symbol before anything is spent.
  2. Return a cached analysis, or join a generation already running for the
     same key. Both are free and bypass every limit, so a user at their limit or
     during an outage still sees cached results.
  3. If the breaker is open, answer 503 `ANALYSIS_UNAVAILABLE`.
  4. If this user already has a generation running, answer 409. A user runs one
     generation at a time, and the busy mark lasts until the generation settles,
     not until the HTTP request returns.
  5. Check the user quota (429), then the global ceiling (503), then the key's
     60 s failure cooldown (503).
  6. Start the generation: details, a year of history and fundamentals are
     fetched best-effort, then one LLM call. Its output is Zod-validated, and an
     `ok` or `failed` row is written. A fresh analysis emits `analysis.generated`.
  7. Wait up to `ANALYSIS_RESPONSE_WAIT_MS` (default 25 s). If the generation
     settles in time, answer 200 or the mapped error. If not, answer 202 and let
     it finish in the background. The client then polls the status endpoint
     every ~2.5 s, POSTs again once `cached` is true (a free cache hit), and
     shows `lastFailure` inline if one appears.
- **Upstream failures.** Account-level ones (bad key, no credits, spend limit,
  rate limit, bad request) open a process-wide breaker that pauses the feature
  for everyone; cached results keep working. The rest fail only that request,
  write a `failed` row if the model was reached, and charge nobody. Pause
  lengths and error mapping: ADR-019.
- **UI.**
  - The button sits in the quote view's meta row, right of "Last updated". A
    caption under it shows the allowance ("7 of 10 left today"), "Already
    analyzed — free to view", the limit or pause with its reset time, or nothing
    for an unlimited user. The button is disabled when the user is blocked and
    nothing is cached. A blocked button refetches its status every 60 s. A
    generation already running for the symbol (another tab, another player, a
    reload mid-generation) shows as busy but stays clickable: a click waits on
    it, for free, instead of starting another.
  - The result panel opens between the chart and the position card. It shows
    the verdict on a three-segment `SELL · HOLD · BUY` rating rail, confidence
    as a word (Low / Moderate / High, with the number in the tooltip), the
    summary, the bull and bear lists (stacked below `sm` and always in the
    in-game dialog), and a footer with the price at analysis, the reported
    model and "Not financial advice".
  - Errors show inline in the panel, not as toasts, and a failed generation
    offers **Try again**. Every model string renders as a plain text node, never
    as markdown or HTML.
  - The panel resets when the symbol changes.
- **Analytics.** The client captures `stock_analysis_requested { symbol, surface }`
  on each click. The server captures `stock_analysis_generated` from the
  `EventBus` subscriber for fresh generations only.

### Runtime configuration (admin)

`/admin/config` lists every option the server reads from its environment — one descriptor per
option in `packages/server/src/config/registry.ts` — with the effective value, where it came
from (default / environment / override), and whether it can change live. Secrets report only
whether they are set; URL credentials are masked.

Live options (cache TTLs, rate-limit backoff, stale-trade policy, market-hours mode, extended
hours and the night session, login-throttle thresholds, worker intervals, watchlist and poller caps) live in
`liveBootConfig` rather than `env` and are read through the app's injected `RuntimeConfig`. An
override is a `system_settings` row keyed `config.override.<KEY>`, audited as
`system.config.override` / `system.config.reset`, applied from the next read, re-applied at boot
(which logs a warning listing them), and wins over the environment until reset. A wait already in
progress finishes first: an active rate-limit backoff or login lockout keeps its expiry. Worker
intervals are the exception — `startIntervalWorker`, which every `BackgroundWork` loop runs on,
re-reads its interval at least every 10 s, so lowering one takes effect within that window. Override bounds are
tighter than environment parsing so a mis-click cannot, say, set a 1 ms cache TTL. Restart-only
options are read-only and say why. The panel also shows the bundle's `VITE_*` build-time values.

### User limits

Every abuse control is a **limit** with a key (`LimitKey`, `packages/shared/src/types/limits.ts`), a catalogue entry (`packages/server/src/limits/catalogue.ts`), and a live option in the `limits` config category that holds its global value. The effective value for a request is resolved in this order (ADR-018):

1. `LIMITS_ENABLED=false` → none
2. admin → none
3. per-user override → that value, and nothing below applies
4. global value, reduced to `LIMITS_PROBATION_PERCENT` (rounded up, at least 1) while the account is younger than `LIMITS_MATURITY_DAYS`. The socket cap (`wsConnections`) is exempt: one game page holds two sockets, so a reduced cap would lock a new player's second device out
5. ×`LIMITS_PRIVILEGED_MULTIPLIER` when the request IP is in `LIMITS_PRIVILEGED_CIDRS`

| Limit | Option | Kind | Default |
|---|---|---|---|
| API requests per user | `LIMIT_API_REQUESTS_PER_MINUTE` | rate | 600/min |
| Trades | `LIMIT_TRADES_PER_MINUTE` | rate | 60/min |
| Order cancels | `LIMIT_ORDER_CANCELS_PER_MINUTE` | rate | 60/min |
| Invite-code lookups | `LIMIT_CODE_LOOKUPS_PER_MINUTE` | rate | 20/min |
| Live `subscribe` frames | `LIMIT_WS_SUBSCRIBES_PER_MINUTE` | rate | 30/min |
| Games created | `LIMIT_GAMES_CREATED_PER_WEEK` | quota | 10 / 7 days |
| Active games owned | `LIMIT_ACTIVE_GAMES_OWNED` | concurrent | 5 |
| Games joined | `LIMIT_GAMES_JOINED_PER_DAY` | quota | 20 / 24 h |
| Active games joined | `LIMIT_ACTIVE_GAMES_JOINED` | concurrent | 30 |
| Fresh stock analyses (cached views are free) | `LIMIT_STOCK_ANALYSES_PER_DAY` | quota | 10 / 24 h |
| Open orders per game-player (working + pending) | `LIMIT_OPEN_ORDERS_PER_PLAYER` | concurrent | 50 |
| Watchlists / items per list | `WATCHLIST_MAX_PER_USER` / `WATCHLIST_MAX_ITEMS` | concurrent | 20 / 50 |
| Open live sockets | `LIMIT_WS_CONNECTIONS_PER_USER` | concurrent | 10 |
| Registrations per IP | `LIMIT_REGISTRATIONS_PER_IP_PER_DAY` | per IP | 5 / 24 h |

**Where each kind is counted:**
- Trades, cancels and code lookups: `@fastify/rate-limit`, keyed per user, sized by the resolver (`rateLimitFor`). The two cancel routes share one `app.rateLimit` handler, so they draw on one budget.
- API requests: the in-memory `UsageTracker`, from a global `preHandler`.
- `subscribe` frames: a per-user `SlidingWindowCounter` inside the `/games/:id/live` route, shared across that user's sockets.
- Every key has one entry in `LIMIT_COUNTS` (`limits/quota-counts.ts`) saying how it is counted. Enforcement and the admin usage figure both read it, so they cannot drift apart.
- Quotas and the game/watchlist caps: `limits.enforcer.enforceCount(request, key, reader, ids)`, which counts the real rows through the key's entry and takes `Retry-After` from the oldest row still in the window. The watchlist caps count and insert under a per-user `KeyedLock`, as registration does per address. Game create and join are enforced just before the insert, with no lock (one user racing their own requests can overshoot by one).
- Stock analyses: `limits.enforcer.enforceCountFor(...)` over the user's `ok` rows in `stock_analyses`. It runs with no transaction, while the user is marked busy for the whole generation (ADR-019).
- Open orders: `assertOpenOrderCapacity` inside the order's transaction, with the resolver's max, on both the working and the pending path. It counts through the `openOrders` entry but checks `open + rows to insert`, because a bracket inserts three.
- Sockets: `admitConnection` (`ws/limits.ts`) against both live registries at upgrade.

**How a refusal looks:**
- **HTTP body:** `LimitExceededBody` — `{ error, code: 'LIMIT_EXCEEDED', limit, max, probation, maturityDays?, retryAfterSeconds? }`. `maturityDays` is present only when `probation` is true, so the client can say how long probation lasts.
- **Rates and windowed quotas:** 429 with `Retry-After`. For a quota, the wait is computed from the oldest row still in the window.
- **Concurrent caps:** 409.
- **WebSocket:** a socket past the connection cap is closed with `4429`. A `subscribe` past the frame rate is dropped and answered with the frame `{ event: 'error', data: { code: 'LIMIT_EXCEEDED', limit: 'wsSubscribes' } }`, and the previous subscription stays in force. `useGameSocket` re-sends its current set 60 s later, and again after each further refusal.
- **The pre-existing per-IP route limits** (login, register, refresh, `/stocks/*`, the watchlist write caps, WS upgrades) keep their numbers and stay on when `LIMITS_ENABLED=false`. They gain the privileged multiplier (`withPrivilegedIp`). An admin is exempt only where the route authenticates before the limiter runs (the watchlist writes); the public routes and the WS upgrade caps are not admin-exempt, because the socket authenticates after the upgrade.

**No ceiling for admins or with the off switch.** Admins, and everyone while `LIMITS_ENABLED=false`, have no open-order or watchlist write ceiling. The price poller's fan-out from those rows is still bounded by `PRICE_POLLER_MAX_SYMBOLS`. Likewise they have no stock-analysis quota, but the global `ANALYSIS_MAX_GENERATIONS_PER_DAY` still binds them.

**Game bounds are global and not per-user:**
- `GAME_MAX_STARTING_BALANCE`
- `GAME_MAX_DURATION_DAYS`
- `GAME_MAX_START_DELAY_DAYS`
- `GAME_MAX_PLAYERS` (409 `GAME_FULL`)

The first three are checked on `POST /games` (400 `{ error }`, an input error rather than `LIMIT_EXCEEDED`), together with the rule that the end date is in the future; the player cap is checked on join (409 `GAME_FULL`). Admin edits through `PATCH /admin/games/:id` and admin seating are not checked.

`/games/browse` is paginated. `/public/featured-games` only considers public games with at least two players; it takes the newest qualifying active games, then orders them by the mean percentage return of their top entries, so a huge starting balance cannot buy the top slot on the login page.

**Monitoring.**
- Requests and denials are counted in memory per user (or per IP when logged out), per registered route or limit, per hour. Per-IP route-limit denials are labelled `ip:<METHOD /route>`.
- The `usage-rollup` worker writes them to `api_usage_hourly` / `limit_denials_hourly` every `USAGE_FLUSH_INTERVAL_MS` and prunes after `USAGE_RETENTION_DAYS`. Deleting a user deletes their usage rows and drops their buffered counts (`UsageTracker.forgetUser`); a flush that races the delete can leave one interval behind until the prune.
- `/admin/limits` shows:
  - the policy, including the caller's IP as the server sees it and whether it is privileged (also shown above the Limits card on `/admin/config`)
  - the top consumers over 24 h or 7 d, by requests or by denials
  - every active override
- Each user's admin page has a "Limits & usage" card:
  - effective limit, basis, and usage. `used` is the count enforcement reads (`usedBy`), one query per key. A per-game or per-list cap shows its fullest scope, and open orders count only games still running, since an ended game refuses every order. `used` is null where no count can be read: the plugin-backed rates (trades, cancels, code lookups), `wsSubscribes`, and the per-IP registration quota for an account with no recorded registration address. `apiRequests` is the only rate with a value.
  - the override editor
  - the registration IP, with the other accounts registered from it
  - 7-day request volume by route
  - recent denials

---

## System Boundaries

```
Browser (React SPA)
    │
    ├── REST (JSON) ────────────→ Fastify Server
    │                                   │
    ├── WebSocket ──────────────────────┤
    │                                   ├── PostgreSQL / SQLite (Drizzle)
    │                                   ├── Stock Price Provider (pluggable)
    │                                   │       ├── Yahoo Finance (default)
    │                                   │       ├── Alpaca Markets
    │                                   │       └── Polygon.io
    │                                   ├── OpenRouter (LLM stock analysis; off without a key)
    │                                   │
    ├── OTLP /otel ─────────→ OpenTelemetry Collector ←── OTLP (traces/metrics/logs)
    │                                   │
    │                                   └── Prometheus / Tempo / Loki → Grafana
    │
    └── /relay ─────────────→ PostHog ←── posthog-node (events, 5xx) + OTLP logs
```

Both the SPA and the server emit OpenTelemetry over OTLP. The browser's path goes through a
relative `/otel` proxied by nginx (Vite in dev), and trace context propagates from the browser
into the server because API calls are same-origin — a single trace covers a click through to the
upstream price fetch. All of it is inert unless a collector endpoint is configured. See
`docs/observability.md` and ADR-015.

PostHog sits beside it (ADR-016): the SPA reaches it through the same-origin `/relay` proxy, and
the server sends business events from a single subscriber on the domain `EventBus`
(`observability/analytics.ts`) — including `game.created`, the one domain event that exists
only for analytics. `trade.executed` carries an `origin` (`player` / `settler` / `admin`) and
`player.joined` a `joinSource` (`creator` / `invite_code` / `public`).

---

## Key Business Rules

1. **Trade execution is immediate.** Orders fill instantly at the last fetched price. No order book, no bid/ask spread (MVP). Outside the regular session that price must have been printed in the session that is open (Trading sessions).
2. **No short selling.** Players can only sell shares they own.
3. **No fractional shares.** Quantity must be a positive integer.
4. **Cash balance must cover the purchase.** `quantity × price ≤ cashBalance` must hold at execution time.
5. **Trades only accepted while game is `active`.** Rejected with 409 if the game is `pending` or `ended`.
6. **Portfolio value** = `cashBalance + Σ(quantity × currentPrice)` for all holdings, plus the cash open buy orders took out of `cashBalance` at placement (`reservedCash`). Shares held by open sell orders are still in the holding and are valued there — never add open sells back. A holding whose quote cannot be fetched is carried at average cost and marked `priceStatus: 'unavailable'`; that figure is never shown as a price or used to size an order.
7. **Leaderboard rank** = descending order of portfolio value.

---

## Real-Time Behavior

The server maintains a set of "watched symbols" per active game (union of all symbols any player holds). A price polling loop (configurable interval, default 5s) fetches prices for all watched symbols and broadcasts `price_update` events to all connected clients in that game's WebSocket channel.

Every game-socket event about an order, a trade, a player's account or the standings is sent by the one `OrderAnnouncer` (`services/order-announcer.ts`), after the transaction commits — for the trade routes, the admin routes, the pending-orders worker and `GameLifecycle` alike. Achievement unlocks are the exception: the achievement engine broadcasts them, and the live route replays them to a socket as it connects.

| Event | Sent to | When |
|---|---|---|
| `order_placed` | the owner's sockets | an order starts resting (`WorkingOrder`) or is queued for the open (`PendingTrade`) |
| `order_cancelled` | the owner's sockets | any cancel — the player, an admin (one order or the bulk cancel), expiry, a parent's cancel, an OCO sibling's fill, the game's end, a fill that cannot be covered — with the reason stored on the row |
| `order_triggered` | the owner's sockets | a stop-limit's stop crosses |
| `trade_executed` | the trader's sockets | any fill — market order, settle, trigger, admin force-execute |
| `portfolio_changed` `{ playerId }` | that player's sockets | an admin reverses a trade, edits a fill price, sets cash, adjusts or wipes holdings, or removes the player; a reset sends it to every player |
| `leaderboard_update` | the whole game | after a fill or one of the admin changes above |
| `achievement_unlocked` | the whole game | an unlock |

`GameClientRegistry.broadcast` accepts only `WsGameWideEvent` (`leaderboard_update`, `achievement_unlocked`), so a private event cannot be broadcast by mistake. Placing, triggering or cancelling an order sends no `leaderboard_update`: nothing on the board moves.

Achievement unlocks stay public on purpose (decided 2026-12-18). Some follow from a trade (a large one, an all-in one), but an unlock names no symbol, price or quantity, and the activity feed every player sees is built on them.

**The leaderboard payload.** Each `LeaderboardEntry` carries `rank`, `playerId`, `gamePlayerId`, `username`, `cashBalance` and `totalValue`. `cashBalance` includes the cash the player's open buy orders hold, so it never moves when an order is placed or cancelled — a figure net of reservations would show every rival the order's price × quantity. The standings table shows it as "Cash"; the player's own portfolio panel shows the portfolio's `cashBalance`, net of what open buys hold, as "Available cash", so the two figures never sit under the same word. `totalValue` is that cash plus the market value of every share owned, open sells' shares included.

**The throttle.** Refreshes are throttled per game (`leaderboardThrottleMs`, 1 s) and shared by every caller. A refresh asked for inside the window is deferred to the window's end, never dropped, so the last fill of a burst reaches the board; a deferred refresh is a timer and no caller waits on it. A refresh in an active game records a portfolio snapshot and broadcasts the standings it computed; in a game that is not active (an admin edit after the end) it only broadcasts, so the finale's snapshots and stats are not added to.

### Live updates in the browser

What a game event does to the browser's caches is decided in one function, `applyGameEvent` (`packages/frontend/src/api/game-events.ts`). The game socket hands it every frame except `price_update` (which goes to `liveStore`) and `error`; the trade mutations hand it their own confirmed outcome as the event it amounts to — a fill as `trade_executed`, a resting or queued order as `order_placed`, a cancel as `order_cancelled` — as soon as the request succeeds, so the screen does not depend on the socket being up. The socket's later echo of the same outcome only marks the same entries stale again.

| Event | Viewer's own | Another player's |
|---|---|---|
| `leaderboard_update` | writes the standings into the game-detail cache (restarting a game GET already in flight), marks this game's leaderboard history stale | same |
| `trade_executed` | open orders (working, pending), trade history, portfolio, game detail | nothing |
| `order_placed`, `order_cancelled` | open orders (working, pending), portfolio, game detail | ignored |
| `order_triggered` | working orders, plus a "Stop triggered" toast | ignored |
| `portfolio_changed` | open orders (working, pending), trade history, portfolio, game detail | ignored |
| `achievement_unlocked` | every achievement view of this game | same |

The standings live in the game-detail query cache that `LeaderboardPanel` reads; `liveStore` holds prices only. The leaderboard moves on fills and admin changes, through the `leaderboard_update` that follows them, not on every price tick. The standalone leaderboard page (`/games/:id/leaderboard`) does not open the game socket and refreshes only when it refetches.

Order events, fills and `portfolio_changed` are private to the player they concern, and the server sends them to that player's sockets only; the client still ignores one that names another player — no cache effect, no toast — and nothing in the UI shows another player's resting orders or trades. Each socket's frames apply only to the game it was opened for, and each trade mutation applies its outcome to the game it was sent for, even when the player has switched games before the answer arrives.

Standings are valued at the price the server last fetched for each symbol (`stock_price_cache`), so a price move alone re-ranks nobody until the next fill, admin change or snapshot.

The player's own total in the arena does follow live prices: `LivePortfolioPanel` re-values the server's `totalValue` at each holding's freshest price (`liveTotalValue` in `lib/positionView.ts`; see *Pricing a holding*).

### Connection lifecycle

The server pings every connected socket every `WS_HEARTBEAT_INTERVAL_MS` (default 30s) and terminates any client that missed the previous round trip. This keeps an idle socket from being reaped unannounced by a reverse proxy or NAT table, and clears peers that disappeared without a close frame.

Both browser sockets — `useGameSocket` on `/games/:id/live` and `useIndicesSocket` on `/ws/live` — run on one module, `openLiveSocket` in `packages/frontend/src/lib/liveSocket.ts` (mounted through `useLiveSocket`). It owns the authenticated connect, close classification, the refresh-or-backoff decision, resume, and connection status; the hooks keep their path, channel and frame handling. It reconnects through `ReconnectController` in `packages/frontend/src/lib/reconnect.ts`: exponential backoff from 1s to a 30s ceiling, jittered into the lower half of each window, and capped at 10 consecutive attempts. The attempt counter clears only once a connection has stayed open for 30s — clearing it on `open` instead pins a socket that opens and immediately drops to the base delay forever, which is what produced ~15k reconnects/day on the self-hosted instance (issue #27).

Once the attempt budget is spent the socket stops and publishes `offline` on `useConnectionStore`; the `LIVE` pill in `StatusStrip` becomes a retry button. A give-up state also re-tests itself when the browser comes back online or the tab returns to the foreground.

A 1008 close on a socket open for at least 5s means the access token expired: the socket refreshes the token instead of reconnecting, and a new socket opens on the new one. The game's live prices in `liveStore` belong to the game, not to one socket: it is kept through a reconnect or a token renewal, with the pill showing the connection state, and cleared only when the player switches game or leaves the page. A frame handler that throws is reported to PostHog error tracking once; the socket stays open and keeps handling frames.

### Trading sessions

US exchanges trade 23 hours a day, five days a week (ADR-025). In Eastern Time:

| Session | Hours | `MarketState` | Counts as open when |
|---|---|---|---|
| Night | 21:00–04:00, only before a trading day | `OVERNIGHT` | `MARKET_HOURS_INCLUDE_EXTENDED` and `MARKET_HOURS_INCLUDE_OVERNIGHT` |
| Pre-market | 04:00–09:30 | `PRE` | `MARKET_HOURS_INCLUDE_EXTENDED` |
| Regular | 09:30–16:00 | `REGULAR` | always |
| After-hours | 16:00–20:00 | `POST` | `MARKET_HOURS_INCLUDE_EXTENDED` |
| Pause, weekend, holiday | 20:00–21:00; Fri 20:00 to Sun 21:00 | `CLOSED` | never |

`sessionWindowAt` (`services/market-calendar.ts`) is the one schedule. The market status asks it
first and asks Yahoo or Alpaca only inside the 04:00–20:00 trading day (`ScheduledMarketStatus`),
and says when the running session began (`sessionStart`).
`GET /market/status` returns the state plus `tradingOpen`, the two options applied to it. Both
options are live and default to off, so by default only the regular session is open.

A quote says when and in which session its price was printed (`priceAt`, `priceSession`). Outside
the regular session an order fills only at a price printed in the session that is open. If the
stock has not traded in it yet, a market order is queued (`MARKET_HOURS_MODE=pending`) or refused
with `409 NO_SESSION_PRICE` (`disabled`), and queued and resting orders wait for a later worker
tick. The `202` answer to a queued order says which it was (`waitingFor`: `market_open` or
`session_price`), and the toast repeats it. With extended hours on, holdings are valued at those
session prices too; night prices are used only when the night option is on as well.

The night option stays off on Yahoo: as of 2026-12-18 Yahoo publishes no night prices, so no night
order could fill (ADR-025). Night trading needs a second price source first.

The status pill names the session (`MARKET OPEN`, `PRE-MARKET`, `AFTER HOURS`, `NIGHT SESSION`,
`MARKET CLOSED`) and its dot pulses while `tradingOpen` is true. The quote view tags a price from
outside the regular session and shows that session's move under the day's.

### Price chart

`ChartCanvas` (`frontend/src/components/StockChart.tsx`) draws `GET /stocks/:symbol/history` as a line, area or candlestick series, with an optional volume pane. The choice is a per-browser preference in `chartPrefsStore` (localStorage key `mt:chart`). History bars carry optional `open/high/low/volume`, and a provider that only has closes renders flat candles. The response's `barSeconds` (from `RANGE_BAR_SECONDS` in `providers/interface.ts`) lets the client fold live ticks into the current candle. A tick is drawn only while trading is open and only if it was printed in the open session, so a stock that has not traded after hours does not grow a flat line from its close. The `1d` range covers the sessions that count as open: 09:30–16:00 ET by default, 04:00–20:00 with extended hours, and from 21:00 the evening before with the night session.

Inside a game the chart also overlays the viewer's own executed trades as buy/sell markers, snapped to the plotted bar at or before each fill, plus a dashed avg-cost line for a held position. A `trade_executed` event for the viewer's own user id refreshes both. Note that that event's `playerId` is a *user* id.

---

## End-to-end tests

`packages/frontend/e2e` is a Playwright suite that drives the real SPA against the real server. `pnpm --filter frontend e2e` starts both (see `playwright.config.ts`): the server on a fresh SQLite file with `STOCK_PROVIDER`, `MARKET_STATUS_PROVIDER` and `LLM_PROVIDER` all set to `mock`, and the Vite dev server in front of it. CI runs it as its own job on every pull request and uploads the HTML report and traces when it fails.

**The goal is that every action a player can take is performed through the browser at least once**, with the states around it: market closed, a limit refused, a game not started or ended, a dropped socket. API calls in a spec are for setup only. The specs under `e2e/player` are grouped by what the player is doing (`trade-dialog`, `resting-orders`, `game-joining`, `game-info`, `leaderboard`, `live-updates`, `order-privacy`, `watchlist-panel`, `research`, `edge-states`, ...). `e2e/admin` covers the admin pages less deeply.

**Steering the world.** The mock backends are ordinary implementations of the provider interfaces with setters, and the server exposes those setters on admin-only `/__e2e/*` routes that exist only when a mock is running (ADR-021). Specs reach them through two fixtures in `e2e/fixtures/base.ts`:

| Fixture | What it does | Undone after the test |
|---|---|---|
| `world.setPrice(symbol, price)` | Every later quote reports that price. An open page learns it on the next 5 s push. | yes |
| `world.setMarketState(state)` | `PRE`, `REGULAR`, `POST` or `CLOSED`. | yes |
| `world.queueAnalysis(...steps)` | Scripts the next stock-analysis LLM calls: an answer, an error, a delay. | yes |
| `serverConfig.set(key, value)` | Overrides a live option through `/admin/config`, as an admin would. | yes |

So a test for "an order placed while the market is closed fills at the open" sets `MARKET_HOURS_MODE` to `pending`, closes the market, places the order in the UI, opens the market and watches the holding appear.

**What makes this deterministic.** The e2e server runs with a 1 ms quote and market-status cache, so a value a spec sets is what the next request sees, and a 500 ms pending-orders tick. Two timings are not shortened and specs wait for them: the 5 s price push, and the one-second leaderboard throttle. Discover normally holds back market movers while the NYSE calendar says a regular session is open; under the mock market session the worker asks the mock instead (`isSessionOpen` in `workers/discover.ts`), so a spec closes the market to get movers and the result does not depend on the hour the suite runs. Tests run serially in one worker because they share one server and its mock state.

**Other fixtures.** `makeGame` (as the admin, or as `owner`), `joinAs`, `placeOrder` and `inviteCodeOf` set up state through the API. `pageAs(user)` opens a signed-in page. `e2e/fixtures/arena.ts` holds the locators for the game page and trade dialog, so a markup change is fixed in one place. `forgetInviteCode` writes to the SQLite file directly, for the one state the API cannot produce (a game from before invite codes).

**Known limits of the suite.** Chromium only. SQLite only. Stock analysis is always on, because the mock LLM turns it on: the "not configured" state is covered by the server and component suites. The mock provider knows seven symbols (`MOCK_PRICE_MAP`).

## Benchmarks

`pnpm bench` times services, routes, workers and the frontend's logic in process; `pnpm bench:load` puts a real server process under HTTP and WebSocket load. Both save a labelled result and compare a later run against it, which is how a change to the database client, an order path or the leaderboard is checked for a slowdown. CI only checks that every benchmark still runs. What each one measures, and how to read a comparison: `docs/benchmarks.md` (ADR-024).

---

## Feature Roadmap (post-MVP)

These are candidates for future design cycles. None are committed.

- **Limit orders** — place an order at a target price, fill when market crosses it
- **Short selling** — borrow shares to sell, buy back later
- **Admin tools** — game creator can remove players, extend game end date
- **Game templates** — preset configurations (e.g., "30-day $10k challenge")
- **Notifications** — push/email when a trade executes or when you move up/down the leaderboard

---

## Open Questions

| Question | Status |
|---|---|
| Should games be public (discoverable) or private (join by ID only)? | **Resolved 2026-08-13** — both. Public by default with a per-game private opt-out, plus invite links for either. Private games require the invite code to join (enforced server-side on `POST /games/:id/join`, not just at the `/games/by-code/:code` lookup) — raw ID alone is not sufficient once a game is private. |
| What happens to stock price cache when market is closed? | **Resolved 2026-12-02** — it keeps the last price, and each row records when and in which session that price was printed (`price_at`, `price_session`). Valuation uses it as is; a fill outside the regular session needs a print from the open session (Trading sessions, ADR-025). `stale` means something else: the row was served because the provider was rate-limited. |
| Should there be a rate limit on trades per player per game? | **Resolved 2026-10-14** — per user rather than per game: `LIMIT_TRADES_PER_MINUTE` (60/min, live, overridable per user). See User limits. |

---

## Known Gaps

### The leaderboard values an unquoted holding at cost without saying so

`computeLeaderboard` (`services/leaderboard.ts`), and through it the portfolio
snapshot worker and the final ranking at game end, prices each holding from its
`stock_price_cache` row whatever the row's age, and falls back to
`avgCostBasis` when there is no row. Neither case is marked. The portfolio
endpoint labels the same situation (*Pricing a holding*); the leaderboard does
not yet.

### Gaps the end-to-end suite surfaced (2026-12)

Found while writing the browser specs and left as they are, because each needs a product decision
rather than a fix:

- **A watched symbol cannot be removed in the UI** (#51). `DELETE /watchlists/:id/items/:symbol` and
  `useRemoveWatchlistSymbol` exist, and no component calls them. The only way to drop a symbol is
  to delete the whole list.
- **Standings on an open page move only when someone trades** (#52). `leaderboard_update` follows a
  trade or a worker fill, never a price push, so the arena's leaderboard (badged `LIVE`) can sit
  on old values while the viewer's own total, which is revalued in the browser, moves.
- **A page left open across the end of a game keeps its trade buttons** (#53) until it is reloaded:
  `useGame` polls only while a game is `pending`. The server refuses the order (`GAME_NOT_ACTIVE`),
  so this is a late message, not a wrong fill.
- **The achievements page ignores `achievementsEnabled`** (#54). A game created without achievements
  still shows the header link and every achievement as locked; nothing can unlock.
- **"Try again" after a failed stock analysis is always refused for a minute** (#55). The failure view
  offers the button at once, and the per-symbol failure cooldown (60 s) answers it with
  `ANALYSIS_UNAVAILABLE`.
- **Toasts are hidden from assistive technology while a dialog is open** (#56). Radix marks everything
  outside an open modal `aria-hidden`, including the toast region, so a refusal raised from the
  trade dialog is not announced.

### Open orders are capped per game-player

`LIMIT_OPEN_ORDERS_PER_PLAYER` (live, default 50, overridable per user) caps `working` + `pending` rows per
game-player; a bracket counts as three. Placing past it is refused with `LIMIT_EXCEEDED` (409 — it was
422 `TOO_MANY_OPEN_ORDERS` before 2026-10, and that error code is gone). Until
2026-10 the cap was a constant and the pending path (`reservePendingTrade`) skipped it; both paths now count.
The cap exists because every resting order's symbol joins the price poller's 5-second fan-out. Admins, and
everyone while `LIMITS_ENABLED=false`, have no cap; `PRICE_POLLER_MAX_SYMBOLS` still bounds the fan-out.

The count is a read inside the transaction followed by an insert, so on Postgres concurrent placements can
overshoot by roughly the number of in-flight requests. It is per *game-player*, so the per-user ceiling is
this × `LIMIT_ACTIVE_GAMES_JOINED`.

### Open orders can crowd watchlist symbols out of the price poller

The poller's `openOrderSymbols` query covers every active game, not only games with a connected socket, and
open-order symbols rank above watchlist symbols in the `PRICE_POLLER_MAX_SYMBOLS` cut. The user limits bound
one account's contribution (active games joined × open orders per game), but enough accounts with resting
orders on distinct symbols can still push watchlist symbols out of live pricing. The proper fix — weighting
or scoping the open-order set — changes poller semantics and is left for its own change.

### Day orders are the default time-in-force

`timeInForce` defaults to `day`, so a client that omits it gets an order that dies at the next
session close. (Until 2026-10 the pending-orders worker — which expires and fills resting
orders — started only in `pending` market-hours mode, so on a default `instant` server resting
orders never filled or expired. It now runs in every mode.)

### Order symbol validation fails open when the provider is unavailable

`POST /trades` rejects an order whose symbol the provider reports as
`SYMBOL_NOT_FOUND`, which is what stops a junk ticker becoming a permanent
upstream fetch. `RATE_LIMITED` and other provider errors deliberately do NOT
reject — a provider outage must not block trading. The tradeoff is real and
one-sided: during a rate-limit window, junk symbols can still be stored, and a
GTC order gets no `expiresAt`, so those rows are immortal (until the game
ends, which cancels them). The price poller and the order sweep each quote at
most `PRICE_POLLER_MAX_SYMBOLS` symbols per tick, so such rows cost a share of
that budget, not an unbounded fetch.

Not implemented from the finding's own list: negative caching of
`SYMBOL_NOT_FOUND`, cancel-after-N-consecutive-failures, a minimum reservation
value, and any backfill of `expiresAt` for rows already resting in production.

### Day orders expire at the next session close, ignoring half-days

`expiresAt` for a `day`-TIF order is stamped from `nextSessionClose`
(`services/market-calendar.ts`), which models regular and extended hours but not
NYSE half-day early closes. (`sessionWindowAt` does not model them either; under
Yahoo status the early close comes from Yahoo — see ADR-025.) A day order placed the day after Thanksgiving
expires roughly three hours late. Bounded and documented at the call site;
fixing it means teaching the market calendar about early closes.

### Admin trade edits leave statistics and achievements as they were

`TODO(admin-trade-edit-derived-values)`. `POST /admin/trades/:id/reverse` and
`PATCH /admin/trades/:id/price` move cash and shares and, for a buy price edit,
re-derive the holding's average cost (*Cash and what an open order holds*).
Three derived things are not brought back in line:

- **`game_player_stats`.** The trade counts, volume, realized P&L, win/loss
  counts, streaks, extremes and per-day counters are accumulated once per fill
  and never rebuilt. A reversed sell of 10 bought at 90 and sold at 150 still
  counts 2 trades, 2,400 of volume and 600 of realized P&L; editing that sell
  to 130 and the buy to 100 still shows 600 where 300 is right. There is no
  recompute to call: the trade row does not store a sell's realized P&L, the
  streaks and extremes cannot be decremented, and a rebuild from trades would
  also rewrite the zero P&L that pre-v1.5.0 order fills deliberately keep
  (ADR-020). The fix is a per-player rebuild that replays executed trades
  through the same arithmetic as `applyTradeStats` / `applyPositionCloseStats`,
  run in the admin action's transaction, with an owner decision on whether old
  fills may be re-scored.
- **Average cost after a reversal.** Reversing one buy of a multi-lot position
  leaves its price in the average (10 @ 100 + 10 @ 200, second reversed: 150
  where 100 is right), and reversing a sell that closed a position re-opens it
  at the sale price. Such a position no longer replays to its stored average,
  so every later buy price edit on it is refused with `holding_history_mismatch`
  and nothing an admin can do clears that. `repriceBuyInHolding`'s replay would
  serve here too, but a reversal can leave a history the replay cannot order (a
  sell earlier than any remaining buy), which needs its own refusal.
- **Fills in the same millisecond.** The replay orders fills by `executedAt`,
  then `placedAt`, then id. Two fills of one position that tie on both times
  may replay in the wrong order; the check against the stored holding then
  refuses the edit rather than write a wrong cost.
- **Achievements.** Unlocks are permanent and progress counters only
  increase, so a reversed or re-priced trade keeps any achievement it earned
  (`first-sale`, the realized-P&L and streak achievements), and stale stats
  can unlock more later.

The skipped tests in `tests/routes/admin/trade-edit-derived-values.test.ts`
state the expected values.

### The status sweep scans the games table

`sweepStatuses` is one query that returns only the games that are due, but
`games` has no index on `status` or the dates, so the database scans the table
on every tick. Harmless at the current size; an index on `(status, end_date)`
would need a migration.

### Login throttle state is per-process

`FailedLoginTracker` (`services/failed-login.ts`) counts failed logins per
username in memory, so:

- a restart clears every counter, and an attacker who can trigger restarts could
  use that to reset one;
- the counters are not shared between instances, so the effective threshold
  multiplies by the instance count.

Neither matters at the current single-process deployment. Moving to more than one
server instance means moving this state to the database or a shared cache — the
per-IP limiter (`@fastify/rate-limit`, also in-process), the per-user rate windows,
the limit-override cache, and the unflushed `UsageTracker` buffers have the same
constraint (ADR-018).

### Discover's S&P 500 list is maintained by hand

The daily-picks universe is a checked-in snapshot of the index constituents
(`services/discover/sp500.ts`, header gives the as-of date). No stock provider
exposes index membership, so after a rebalance the list drifts until someone
regenerates it. A delisted or renamed symbol does not break anything — its quote
is missing, so the pick shows "—" for price and change — but it keeps being
drawn until the file is refreshed.

### Stock-analysis coordination is per-process

The per-user busy mark, the single-flight map, the `lastFailure` record, the
upstream breaker, and the in-flight term of the global ceiling are all in
memory (ADR-019). So:

- they are exact only within one server process. With several instances, each
  could run its own generation for the same symbol, and the user quota and the
  ceiling would each overshoot by up to the instance count;
- in one process the global ceiling counts every other user mid-check or
  generating, so it errs strict: near the cap, a user can be refused because
  another user's request turned out to be a free cache hit;
- a restart closes the breaker, so a still-bad key spends one more request
  before it reopens, and drops in-flight generations without a row or a
  `lastFailure`.

### Stock analysis has no stale fallback

While the breaker is open, only analyses still inside `ANALYSIS_CACHE_TTL_MS`
are served. An expired one is not shown as "stale", so during a long outage a
symbol whose analysis aged out just shows "temporarily unavailable". The rows
are still there (they outlive the TTL until `ANALYSIS_RETENTION_DAYS`), so the
fallback is a read-path change only.
