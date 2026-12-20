# MarketTrader — Claude Code Context

This file is the primary context document for Claude Code sessions. Read it at the start of every session before touching code.

---

## What This Project Is

MarketTrader is a virtual stock trading tournament platform. Groups of friends create a "game", start with equal virtual cash, and compete to build the most valuable portfolio by trading real stocks at real market prices. A real-time leaderboard tracks rankings throughout the game.

---

## Project Structure

```
packages/
  server/     ← Fastify REST API + WebSocket server (Node.js + TypeScript)
              src/: routes services providers db ws events
              workers (pending-orders settler + game-status sweep, portfolio-snapshot, discover)
              achievements observability (OpenTelemetry)
  frontend/   ← React 19 + Vite SPA
  shared/     ← API contracts shared between server and frontend — types, plus the one
              runtime export `LIMIT_KEYS` (the limit-key list both sides iterate)
tools/
  seed-game-history/  ← fake game history generator (`pnpm seed:history`)
  logo-assets/
docs/
  technical-decisions.md  ← ADR log — read before suggesting alternative tech
  design.md               ← Evolving feature/entity design — update when adding features
  superpowers/specs/      ← Brainstorming session specs
CLAUDE.md                 ← This file
```

---

## Technology Choices — Do Not Change Without ADR

These were chosen deliberately (see `docs/technical-decisions.md` for full rationale):

| Layer | Choice |
|---|---|
| Package manager | pnpm (workspaces) |
| Server framework | Fastify v5 |
| WebSocket (server) | `@fastify/websocket` |
| ORM | Drizzle ORM |
| Database (prod) | PostgreSQL (Docker path) or SQLite (single-host deployments — ADR-013) |
| Database (dev/test) | SQLite |
| Frontend framework | React 19 |
| Build tool | Vite |
| Charts | TradingView Lightweight Charts |
| UI components | ShadCN/UI + Tailwind CSS |
| Server state | React Query v5 (TanStack Query) |
| Client state | Zustand |
| WebSocket (client) | Native WebSocket API (no Socket.io) |
| Auth | JWT (`@fastify/jwt`) + argon2 passwords |
| Versioning | `@changesets/cli` — run locally, never in CI (ADR-014) |
| Observability | OpenTelemetry (ADR-015) + PostHog for analytics, error tracking, replay, logs (ADR-016) |

If a library version is outdated or a better alternative emerges, open an ADR entry in `docs/technical-decisions.md` rather than silently swapping.

---

## Code Style and Conventions

- **TypeScript strict mode** everywhere (`"strict": true` in all tsconfigs)
- **No `any`** — use `unknown` and narrow, or define proper types in `packages/shared`
- **No comments that explain what** — only comments that explain *why* (a non-obvious constraint, a workaround, a subtle invariant)
- **No docstrings** on obvious functions — the name should be enough
- **Error handling at boundaries** — validate at route entry (Zod), not inside services
- **No half-finished implementations** — if a feature is incomplete, mark it with `// TODO(feature-name):` and note it in `docs/design.md`

---

## Git Workflow

- **Commit as you go, in incremental steps.** Each commit is one coherent, reviewable step
  (a helper and its tests, then the component that uses it, then docs) — not one commit at
  the end of the task.

---

## Documentation Conventions

Every exported function, class, and interface must have a JSDoc comment unless the name already makes the purpose completely unambiguous (a trivial getter, a re-export, etc.).

**What to document:**

- Exported functions and classes in `packages/server/src/services/`, `providers/`, and `routes/` — describe what the function does, non-obvious parameters, and what errors it can throw.
- Exported interfaces and types in `packages/shared/src/types/` — describe the purpose of the type and any fields whose meaning is not self-evident from the name (units, constraints, nullable semantics).
- Drizzle table definitions in `packages/server/src/db/schema.sqlite.ts` and `schema.pg.ts` — one comment per table describing its role in the data model.

**Rules:**

- Keep JSDoc comments to 1–4 lines. If you need more, the function is probably doing too much.
- Use `{@link SomeName}` to cross-reference related types or functions where it adds real value.
- Inline comments (`//`) are for non-obvious *why*: a workaround, a subtle invariant, a surprising constraint. Not for narrating what the next line does.
- When you add or modify a function/type, update its JSDoc in the same commit.

---

## Database Rules

- **Schema lives in `packages/server/src/db/schema.sqlite.ts` and `schema.pg.ts`** — one file per dialect, kept in sync by hand
- **Never write raw SQL** — use Drizzle query builder
- **Migrations**: `pnpm --filter server db:generate` (create), `db:migrate` (apply), `db:studio` (inspect). Never hand-edit migration files.
  `drizzle.config.ts` picks dialect from `DATABASE_URL`, so a schema change needs **two** generates —
  once with a SQLite URL (→ `drizzle/sqlite/`) and once with `DATABASE_URL=postgres://...` (→ `drizzle/pg/`).
- **`portfolios` is written only by `services/holdings.ts`** (ADR-020). `quantity` is shares owned,
  `reserved_quantity` those open sell orders hold; use `reserveShares` / `releaseShares` /
  `removeReservedShares` / `removeAvailableShares` / `addShares` inside the caller's transaction. A
  reservation that does not match its open order throws `HoldingInvariantError` — never clamp or
  re-create the row.
- **`game_players.cash_balance` is written only by `services/cash.ts`** (ADR-022). `debitCash` /
  `creditCash` are relative, guarded writes inside the caller's transaction. The absolute writes
  are named for their one purpose: `resetGameCash` (the reset, which deletes the trades and holdings
  in the same transaction) and `setCashBalance` (the admin's chosen balance). A new seat's first
  balance is set by its `INSERT`. What an open order holds — cash for a buy, shares for a sell —
  moves only through `reserveForOrder` / `releaseOrderHold` / `settleFill` / `reverseFill` in
  `services/order-reservation.ts`, which read it from the order's stored row; take locks cash row,
  then holding, then the existing `trades` row. A reserving buy with no `reservedCash` throws
  `CashHoldInvariantError` — never skip or default it. CodeQL: `cash-write-outside-cash-module`,
  `absolute-balance-write`.
- `db` is typed as `LibSQLDatabase` everywhere, but on Postgres numeric columns come back as **strings**
  at runtime — wrap monetary reads (`cashBalance`, `price`, `avgCostBasis`) in `Number(...)`.
- Driver selection at startup:
  ```typescript
  DATABASE_URL starts with "postgres" → postgres-js driver
  otherwise                           → @libsql/client driver
  ```
- Test databases use `DATABASE_URL=:memory:` (SQLite in-memory)
- The SQLite client is `createSqliteClient` (`db/sqlite-client.ts`, ADR-023), for the server and the
  test fixtures alike. Each transaction runs on a connection of its own, closed when it settles:
  `@libsql/client` 0.14 leaves a transaction's connection for the garbage collector, and on Windows
  the native library then crashes the process at random (an access violation, exit code 3221225477).
  The client sets `foreign_keys` on every connection and owns `busy_timeout`, so never send either
  PRAGMA yourself. A write waits `SQLITE_BUSY_TIMEOUT_MS` only for a lock another process holds. Two
  writers inside one process never wait for each other (libsql is synchronous, so that wait blocks
  the event loop and still fails): the second gets `SQLITE_BUSY` at once and nothing retries it.

---

## WebSocket Conventions

- **Register `@fastify/websocket` before all routes**
- **Wrap every WS message handler in try/catch** — errors do not propagate to Fastify's error handler
- **Batch price updates** — never push a message for every individual price tick; batch at 5-second intervals
- **Bound the poller's fan-out** — `pollPrices` builds its symbol set from user-controlled rows
  (holdings, open orders, watchlists) and drains the one shared `StockProvider`, so it fetches
  through the batch `getQuotes` path and never more than `PRICE_POLLER_MAX_SYMBOLS` per tick.
  Symbols rank holdings → open orders → watchlists; anything added to that set needs a ceiling
  on its write path too. Those write ceilings (`LIMIT_OPEN_ORDERS_PER_PLAYER`, the `WATCHLIST_MAX_*`
  pair) are user limits, so admins and `LIMITS_ENABLED=false` have none — `PRICE_POLLER_MAX_SYMBOLS`
  is what still bounds the fan-out then, so never remove it on the grounds that the limits exist.
  The order sweep (`sweepOpenOrders`) reads the same ceiling: it quotes through `getQuotes`, at most
  `PRICE_POLLER_MAX_SYMBOLS` symbols per tick, and its `SweepRotation` (kept by the worker) takes the
  rest on the following ticks — rotated, not dropped, because every order there must fill.
  `CachedProvider.getQuotes` keys each quote by the symbol requested, never the upstream's spelling,
  so a caller can look up its own ticker.
- **Clean up disconnected clients** — always remove sockets from broadcast lists on `close` and `error`
- **Never throttle a broadcast by dropping it** — a bare "skip if the last one was recent" check
  loses the last trade of a burst, and every client then sits on standings that miss it.
  `leaderboard_update` is limited to one per game per second by the `OrderAnnouncer`'s throttle
  (*Who hears what*, below), which defers a refresh asked for inside the window to the window's end.
  Ask it for a refresh (`announce`); do not broadcast a leaderboard from anywhere else.
- **A pushed leaderboard goes into the game query** — `applyGameEvent` writes `leaderboard_update`
  into `gameKeys.detail(gameId)`, the copy every page renders from `useGame`. Do not park it in a
  store beside that query: nothing read the one that used to exist, and standings never moved.
- **Auth on upgrade** — validate the JWT offered in `Sec-WebSocket-Protocol` at connection time, not
  per-message. Never accept a credential in the query string: Fastify logs the request line and so
  does the reverse proxy. The offer is `[WS_AUTH_SUBPROTOCOL, <access_token>]`
  (`ws/subprotocol.ts`), and `handleProtocols` echoes back the marker only — echoing the token would
  put it straight back into a logged response.
- **One session module for both routes** — `createWsSessions` (`ws/session.ts`) owns what is not
  route-specific: the listeners, the credential check and live account read, the per-user connection
  cap, registration paired with removal, inbound frame validation, and the revalidation sweep. A
  route supplies `name`, `sweepName`, `upgradesPerMinute`, a `registry` (`add`/`remove`/`sockets`),
  `authorize` (its refusal reason becomes the 1008 reason), and optionally `reauthorize` (the
  sweep's batched re-check), `inbound` (`schema` + `apply`) and `onAdmitted` (the achievement
  replay). The route handler hands the socket to `sessions.accept(socket, request)` synchronously,
  with no `await` before it, or the listeners go on late. Frames that arrive during admission queue
  behind it and are applied in arrival order once it succeeds; none is validated, counted or
  answered before the credential decision, so a refused socket hears 1008, never 4400. The queue holds
  `MAX_FRAMES_DURING_ADMISSION` (8 — a browser sends one `subscribe` from `onopen`, plus a debounced
  re-send if its symbols change meanwhile): past that the session stops buffering, because admission
  can stall for seconds under SQLite write contention, and an admitted socket is then closed with
  4400. A frame queued behind a close is dropped, never applied to the dead socket.
- **Re-check admitted sockets** — a socket is not a one-time decision. Each route's session sweeps
  that route's registry every `WS_REVALIDATE_INTERVAL_MS` and closes (1008 — credentials only)
  anything whose token has expired or whose account is gone or disabled; `/games/:id/live` also
  re-checks game membership through its `reauthorize`, which `/ws/live` has no notion of. The
  per-socket state the sweep reads (account, grant, token expiry) lives in the session module's
  `WeakMap`. The sweep is a `BackgroundWork` job named by the route's `sweepName`
  (`ws-revalidation`, `global-ws-revalidation`), so one never starts while the last is running,
  and app close waits for one in flight; `createWsSessions` throws on an app with no
  `backgroundWork`. Each check closes as soon as it is decided — expired tokens before any read,
  missing or disabled accounts before `reauthorize` — so a read that throws leaves the earlier
  closes standing. A failed read only logs — a database blip must not mass-disconnect every
  player — and the next sweep revokes.
- **Attach socket listeners before the first `await`** — `close` fires exactly once, so a listener
  added after an `await` never hears a peer that vanished during it, and a frame that arrives while
  no `message` listener is attached is dropped. `accept` attaches all three before admission's first
  `await`, and admission registers nothing once the peer has left. Without that the registry entry
  leaks for the life of the process (and the sweep re-processes the zombie forever), and the
  client's first `subscribe`, which the browser sends from `onopen`, is lost.
- **Bound and validate inbound frames** — `@fastify/websocket` is registered with an explicit
  `maxPayload` (ws defaults to 100 MiB), and `subscribe` — the only frame a client may send, and only
  on `/games/:id/live` — is Zod-validated with a cap on symbol count and length. Anything else,
  including any data frame on `/ws/live` (it declares no `inbound`), closes the socket with
  `WS_INVALID_FRAME_CLOSE_CODE` (4400, `ws/close-codes.ts`), from inside the `message` listener —
  **not** 1008. Keep the two codes disjoint: 1008 means "your credential is no longer good", the
  client answers it by refreshing its token, and a malformed frame answered that way burns a refresh
  that cannot help. 4400 rather than 1003/1007 because `ws` emits those itself and would re-create
  the overlap.
- **The plugin's `errorHandler` is set, not defaulted** — `@fastify/websocket` (≥ 11.3.1) calls it
  for a route handler that failed *and* for every `error` a socket emits, and its default answers
  both with an error-level log and `terminate()`. `registerWebsocket` passes `handleSocketError`
  (`plugins/websocket.ts`): a peer's protocol error (`ws`'s `WS_ERR_*` codes — a frame over
  `maxPayload`, bad UTF-8) is left to `ws`, which has already sent its close code, and logged at
  debug because the peer chooses how many there are; anything else is logged as an error and the
  socket terminated. Without it the peer reads 1006 where `ws` sent 1009, and every bad frame is an
  error log shipped to PostHog.
- **Per-user socket limits** — a socket past `LIMIT_WS_CONNECTIONS_PER_USER` is closed at upgrade with
  `WS_LIMIT_EXCEEDED_CLOSE_CODE` (4429, `ws/close-codes.ts`, mirrored in `frontend/src/lib/wsAuth.ts`).
  Keep it disjoint from 1008 and 4400: the client treats 4429 as a plain backoff, never a refresh. A
  `subscribe` past `LIMIT_WS_SUBSCRIBES_PER_MINUTE` (counted per user across sockets, by a
  `SlidingWindowCounter` in the live route) is **dropped** and answered with the frame
  `{ event: 'error', data: { code: 'LIMIT_EXCEEDED', limit: 'wsSubscribes' } }`, not with a close —
  closing would hand the client a fresh socket and an immediate re-subscribe, which throttles nothing.
  `useGameSocket` answers that frame by re-sending its current set after 60 s (re-armed on each
  refusal) — without it the client believes a set the server never applied, and prices freeze.
  The WS upgrade rate limits are per IP and not admin-exempt (the socket authenticates after the
  upgrade).
- **Heartbeat** — `startWsHeartbeat` (`ws/heartbeat.ts`) pings every socket in both registries every
  `WS_HEARTBEAT_INTERVAL_MS` and terminates clients that missed the previous ping. Keep the interval
  under the shortest idle timeout on the deployed path (`proxy_read_timeout`), or intermediaries reap
  idle sockets and neither end is told.
- **One client module owns the connection** — `openLiveSocket` (`frontend/src/lib/liveSocket.ts`),
  mounted by `useLiveSocket` (`hooks/useLiveSocket.ts`), is the only code that constructs a
  `WebSocket`: the subprotocol offer, close classification, backoff, the refresh path, resume, and
  status on `useConnectionStore` live there once. `useGameSocket` and `useIndicesSocket` own only
  their path, their channel, and what they do with frames — plus, for the game hook, the `subscribe`
  frame and its 60 s re-send. A new socket goes through `useLiveSocket`; a hand-rolled one is how the
  two hooks drifted apart on the rules below.
- **Client backoff lives in one place** — `ReconnectController` (`frontend/src/lib/reconnect.ts`),
  driven by `openLiveSocket` for both sockets. Its attempt counter clears only after a connection has
  been open for 30s; clearing on `open` pins a socket that opens and immediately drops to the base
  delay forever (issue #27). Sockets stop after 10 consecutive attempts and publish `offline` on
  `useConnectionStore`, which turns the `LIVE` pill into a retry button.
- **A 1008 close is not a backoff case** — since the server now closes sockets on token expiry,
  `openLiveSocket` routes a 1008 on an *established* socket (open ≥ `WS_CREDENTIAL_STALE_AFTER_MS`,
  a frontend constant in `lib/wsAuth.ts` — not an env var) to `tryRefresh()` instead of
  `scheduleReconnect` and stops; `useLiveSocket` opens the replacement on the new token. A 1008 that
  lands immediately is an authorization refusal — not a member, account disabled — where a fresh
  token changes nothing, so it takes the normal backoff and reaches `offline`. Keep the two apart:
  refreshing on the second spins forever. A 4400 (rejected frame) is never a credential case and
  always takes the backoff path — that is the whole reason it has its own code. The same holds for a
  4429 (connection cap). `classifyClose` (`lib/wsAuth.ts`) names each close and `CLOSE_REACTION`
  (`lib/liveSocket.ts`) maps each kind to refresh or backoff; it is a `Record`, so a new kind fails
  typecheck until it is decided.
- **Live data outlives its socket** — `useGameSocket` clears `liveStore` (prices only) only when the
  game changes or the page unmounts. A new token (every 15 minutes) or a reconnect replaces the socket
  but keeps the last prices on screen, and `useConnectionStore` makes the pill say they are not live;
  clearing per socket blanked them on every renewal. The standings live in the game-detail query
  cache, and neither it nor the indices cache is cleared by a reconnect (logout clears the whole
  query cache).
- **A throwing frame handler is reported, never fatal** — `openLiveSocket` runs every hook callback
  (`onMessage`, `onOpen`, `onClose`) behind one guard that reports the error once with
  `captureException` (`@/lib/posthog`): the socket stays open, the next frame is handled, and a throw
  in `onClose` cannot skip the reconnect decision. A hook catches only its own `JSON.parse` (a
  malformed frame is dropped silently); a catch around the dispatch hides the error, and rethrowing
  makes PostHog's unhandled-error capture report it twice.
- **What a game event does to the caches is decided in one place** — `applyGameEvent`
  (`frontend/src/api/game-events.ts`). `useGameSocket` hands it every frame but `price_update` and
  `error`, and the trade mutations hand it their own confirmed outcome as the event it amounts to, at
  once — never waiting on the socket's echo, which then costs a refetch and never a wrong value. Two
  tables that disagreed are how another player's trade stopped reaching the leaderboard. An event
  touches only what it can have changed: the standings arrive in `leaderboard_update`, and the
  viewer's own events (`portfolio_changed` included) touch their own data and the leaderboard.
  A new game event, or a new query key that shows game data, means updating that mapping and
  `tests/api/gameEvents.test.ts`.
- **Who hears what** — every game-socket event about an order, a trade, an account or the standings
  goes out through the one `OrderAnnouncer` (`services/order-announcer.ts`, `app.orderAnnouncer`),
  called after the transaction commits; no route, worker or service sends those to the game registry
  itself. (Achievement unlocks come from the achievement engine, and the live route replays them to
  a connecting socket.) What concerns
  one player — `order_placed` (resting or queued), `order_cancelled`, `order_triggered`,
  `trade_executed`, and `portfolio_changed` (an admin edit, a game reset, a removal) — goes only to
  that player's sockets, through `GameClientRegistry.sendToPlayer`; after a removal the announcer
then closes that player's sockets for the game (`closePlayer`, 1008 as the sweep would), before
the refresh, so they never hear the next board. The whole game hears only
  `leaderboard_update` (after a fill or an adjustment; throttled per game, deferred and never
  dropped; a snapshot is recorded with it only while the game is active) and `achievement_unlocked`. `broadcast` takes only `WsGameWideEvent`, so handing it a
  private event is a compile error; a new public event widens that union on purpose. The standings'
  `cashBalance` counts what open buy orders hold, so an order's placement, trigger or cancel moves no
  standings field and sends no board — a cash figure net of reservations would publish the order's
  size. (The player's own `PortfolioPanel` shows the net figure, labelled "Available cash" so it is
  not read as the standings' "Cash".) `tests/ws/order-privacy.test.ts` follows one player through real sockets and checks that
  nothing about them reaches a rival.
- **Other players' orders are private on the client too** — an order event naming another player is
  ignored outright: no cache effect, no toast (`isAnotherPlayersOrder`, checked by the socket before
  anything else). Never build a view of another player's resting orders or trades.
- **A frame belongs to its socket's game** — `useLiveSocket` passes `onMessage` the path of the socket
  that delivered the frame, because handlers close over the latest render: until the commit that
  replaces the socket, the previous game's socket is still open. `useGameSocket` drops a frame whose
  path is not the current game's.

---

## Background Work

Every timer, loop and worker the app starts is registered with the one `BackgroundWork` in
`buildApp` (`workers/background-work.ts`, decorated as `app.backgroundWork`) — never a bare
`setInterval` plus its own `onClose` hook. A periodic job is
`app.backgroundWork.every(name, intervalMs, tick, { immediate?, runsWhenDisabled? })`;
`add(name, start, { runsWhenDisabled? })` is for a task with its own start or stop work (the
indices broadcaster loads settings first, the usage rollup flushes on stop). Register before `buildApp` calls `start()` — a route plugin may, a later call throws.

- **What the runner guarantees** (`startIntervalWorker`, `workers/interval-worker.ts`, which every
  loop runs on): a tick never starts while the previous one is running (a slow upstream skips a
  fire instead of stacking calls); `stop()` resolves only once the tick in flight has finished, so no
  tick writes the database after `closeDb()`; a tick that rejects is logged and the next still runs
  (`every` supplies the registry's logger; a direct caller must pass `onError`, or the failure shows
  only as `outcome=error` on `markettrader.worker.ticks`); the timer is `unref`'d. A live interval is passed as a getter and re-read at least every 10 s, so an
  admin override applies without a restart.
- **Order.** `start()` runs after `ConfigOverridesService` has loaded the persisted overrides, so no
  first tick reads a stale value. Tasks start in registration order and stop in reverse, each stop
  awaited, from one `onClose` hook added last — Fastify runs `onClose` last-added first, so every
  loop has finished before the analysis service stops and `EventBus.drain()` waits out the handlers
  the loops' events started.
- `disableBackgroundWork` (tests only) starts only the jobs registered with
  `{ runsWhenDisabled: true }` (on `add` or `every`). That is for an access control that happens to
  run on a timer, and today only the two WS revalidation sweeps use it: switching off the loops
  must not switch off a revocation, and the suites that test revocation build with
  `disableBackgroundWork`.
  A bare test app that mounts a socket route gets its registry from `decorateBackgroundWork`
  (`tests/helpers/background-work.ts`).
- The CodeQL query `unpaired-background-start` reports a start in `buildApp` that is neither
  returned from a `BackgroundWork.add` factory nor stopped from an `onClose` hook, and
  `bare-set-interval` reports any `setInterval` in `packages/server/src` outside
  `workers/interval-worker.ts`.

---

## Authentication

- Access token: 15-minute JWT, `Authorization: Bearer <token>` header on REST requests
- Refresh token: 7-day token, HttpOnly cookie
- Both are signed with `JWT_SECRET` and separated **only** by a `type` claim (`access` / `refresh`).
  Mint them through `signAccessToken` / `signRefreshToken` in `plugins/jwt.ts` — never `app.jwt.sign`
  directly — so the claim cannot be forgotten. Every credential check requires a positive
  `type === 'access'`, so a token carrying no claim at all fails closed:
  `verifyAccessToken` (`plugins/jwt.ts`) behind both `authenticate` and `requireAdmin`, and the two
  WS upgrade handlers. Only `POST /auth/refresh` accepts a `refresh` token.
- `verifyAccessToken` also re-reads the `users` row on every request, so disabling or deleting an
  account takes effect on the *next* REST call rather than at the next token expiry. Live
  WebSockets do the same read at upgrade and then re-run it — plus the game-membership check and
  the token's `exp` — every `WS_REVALIDATE_INTERVAL_MS`, so a revocation closes an open socket
  instead of waiting for the client to reconnect.
- Password hashing: argon2 via `@node-rs/argon2` (not bcrypt)
- JWT secret: any string ≥ 32 chars (enforced in production by `validateProductionEnv` in `env.ts`)
- WebSocket auth: `new WebSocket('ws://host/games/:id/live', ['markettrader.auth.v1', accessToken])`
  — the token is a `Sec-WebSocket-Protocol` value, never a query parameter. Same shape on
  `/ws/live`. Server and frontend must deploy together; there is no query-string fallback.
- Login brute-force controls are deliberately two independent layers: the per-IP
  `@fastify/rate-limit` cap (5/min), and `FailedLoginTracker` in
  `services/failed-login.ts`, which counts failures per *username* so the control
  holds even when `request.ip` cannot be trusted. Don't remove one on the grounds
  that the other exists.
- **`POST /auth/register` grants no group membership to anyone, ever** — not even to the
  first account. The first admin comes from `bootstrapAdmin` in `db/seed-admin.ts`, called
  by `index.ts` right after migrations and before `listen()`: on a database with no admin
  it creates `admin` with a CSPRNG password and prints it to stdout once (`console.log`,
  not the logger — pino would ship it over OTLP). Idempotent: a later boot finds the
  existing admin and returns `null`, so nothing is re-created, re-printed, or reset. Skipped
  under `NODE_ENV=test` and for `:memory:` URLs, so the suite stays deterministic — tests
  get an admin from `registerAdmin` in `tests/helpers/app.ts`. If a non-admin already owns
  the name `admin` it is never promoted; the seed falls back to `admin-<hex>`.

## User Limits

Abuse controls live in `packages/server/src/limits/` (ADR-018, `docs/design.md` → User limits).

- **One resolver for every ceiling.** `LimitResolver.resolve(subject, key)`:
  1. `LIMITS_ENABLED=false` → none
  2. admin → none
  3. per-user override → exactly that, and the chain stops (no probation, no multiplier)
  4. global live option, at `LIMITS_PROBATION_PERCENT` while `isMatureUser` is false — except the
     socket cap, which is not probation-eligible (a game page holds two sockets)
  5. ×`LIMITS_PRIVILEGED_MULTIPLIER` when `isPrivilegedConnection(request.ip)`

  Never compare against a config value directly in a route; go through the resolver, or overrides and admin immunity silently stop applying.
- **`request.account`** (`{ id, createdAt, isAdmin }`) comes from the same `users` read `verifyAccessToken` already does — no extra query, no cache — so a demoted admin loses immunity on the next request.
- **Each kind has its own counter:**
  - **rate:** `rateLimitFor(limits, key)` on the route's `config.rateLimit`, keyed per user. A key
    enforced on several routes (`orderCancels`) goes through one `app.rateLimit(rateLimitFor(...))`
    handler in each route's `onRequest`, after `authenticate`: every `config.rateLimit` gets its own
    counter store, so per-route configs would hand out one budget per route.
  - **how each key is counted:** one entry per key in `LIMIT_COUNTS` (`limits/quota-counts.ts`). Enforcement, its `Retry-After`, and the admin "Limits & usage" figure all read that entry, so the three cannot disagree.
  - **quota and concurrent:** `limits.enforcer.enforceCount(request, key, reader, { userId })` before the insert (`enforceCountFor` for a subject not tied to a request). The count comes from the key's entry, never from the caller: `enforce(request, key, count)` refuses a key counted from rows at typecheck. Pass the insert's transaction as `reader` where one exists, but enforce just before the insert when the insert path retries on constraint errors (game create and join), because a failed statement aborts a Postgres transaction. A transaction does not hold a count to its insert on Postgres at READ COMMITTED, so where the cap must be exact, the count and insert run under a `KeyedLock`: registration per address, the watchlist caps per user.
  - **open orders:** `assertOpenOrderCapacity` inside the order transaction, with the resolver's max. It counts through the `openOrders` entry but checks `open + rowsToInsert` (a bracket inserts three), so `openOrders` is not an `enforceCount` key.
  - **the admin card:** `usedBy` reads the same entries at one query per key: the enforced count for a per-user or per-IP key, the fullest scope for a per-game or per-list key (open orders only in games still running), the live counters for `apiRequests` and sockets, and `null` for the other rate keys, whose store has no read API, and for the per-IP key when no registration address is on record.
  - **sockets:** `admitConnection` (`ws/limits.ts`) against the live registries; **`subscribe` frames:** the live route's own per-user `SlidingWindowCounter`.
  - **global per-user ceiling:** the `UsageTracker` `preHandler`.

  Do not add a counter table for a quota — count the source rows.
- **Adding a limit:**
  1. Add the key to `LIMIT_KEYS` (shared).
  2. Add a `LIMIT_*` live option (env.ts + registry, with `min`/`max`).
  3. Add a catalogue entry in `limits/catalogue.ts`, including its `label` (used in denial messages). Its `satisfies` clause fails typecheck until you do.
  4. Add a UI label to `LIMIT_LABELS` in `frontend/src/lib/limitLabels.ts`. Its `Record` fails typecheck until you do.
  5. Add an entry to `LIMIT_COUNTS` in `limits/quota-counts.ts`. This says how the limit is counted, and the admin card shows that count as `used`. Every key needs one, rate keys included (`memory` or `unread`). Its `satisfies` clause fails typecheck until you add it, or if the entry's shape does not fit the catalogue kind (a windowed quota needs `oldest`, which `Retry-After` reads).
  6. Add one enforcement point: `enforceCount` for a key counted from rows, `enforce` with the caller's own counter otherwise. Nothing checks this step.

  Tests opt in with `createTestAppWithDb(…, { limits: { disabled: false } })`; the fixture disables limits by default.
- **The per-IP `@fastify/rate-limit` configs are a second layer, not a replacement.** Their `max` goes through `withPrivilegedIp` so the office allowlist lifts them too, and `LIMITS_ENABLED=false` leaves them on. Keep both layers, as with the login controls.
- **Refusals** use `LimitExceededBody` (`code: 'LIMIT_EXCEEDED'`, plus `maturityDays` when `probation` is true): 429 + `Retry-After` for rates and windowed quotas, 409 for concurrent caps. A `LimitExceededError` thrown anywhere is turned into that body by `registerLimitErrorHandler(app, config, onUnrecorded?)`, which also records denials no enforcer saw. It is the app's one `setErrorHandler`: any other 5xx is logged and answered with its status text, never `err.message` (Fastify's default would repeat it verbatim); a 4xx goes to Fastify's default handler unchanged. `onError` hooks (error capture) run before it, with the real error.
- **Personal data:** a change that stores or ships new personal data (an IP, an email, free text about a person) updates `docs/pii-inventory.md` in the same commit.

---

## Stock Price Provider

All price fetching goes through the `StockProvider` interface in `packages/server/src/providers/`. Do not call Yahoo Finance / Alpaca / Polygon directly from route handlers or services.

Default provider: Yahoo Finance (no key required).
Switch via `STOCK_PROVIDER=alpaca` env var.

---

## Stock Analysis (LLM)

The Analyze button's BUY / HOLD / SELL verdict comes from OpenRouter, server-side only (ADR-019, `docs/design.md` → Stock analysis).

- **All LLM calls go through `LlmClient` in `providers/llm/`.** Its transport is `@openrouter/sdk`, imported nowhere else (CodeQL `llm-sdk-confinement`). The client is generic (no stock types), so the next LLM feature reuses it.
- **Keep the SDK's overrides** in `OpenRouterClient`: retries off (each retry spends free-tier budget), `httpReferer` set (without it the dashboard shows the app as "Unknown"), `server` pinned and a silent `debugLogger` (the SDK otherwise honours `OPENROUTER_BASE_URL` and `OPENROUTER_DEBUG`, and the latter logs the key).
- **`ANALYSIS_MAX_GENERATIONS_PER_DAY` is deliberately outside the limits resolver.** It is the spend backstop that binds admins, overrides and `LIMITS_ENABLED=false`, as `PRICE_POLLER_MAX_SYMBOLS` does for the poller. Never remove it on the grounds that the per-user `stockAnalyses` quota exists.
- **Cache hits and joins on an in-flight generation never consume quota** and run before every limit check, so a user at their limit or during an outage still sees cached results. Only `ok` rows in `stock_analyses` count toward the user quota; the global ceiling counts every row.
- **Bump `PROMPT_VERSION` (`services/stock-analysis/prompt.ts`) when the prompt or the output schema changes meaning.** It is part of the cache key. The prompt snapshot test fails until you update it, which is the reminder.
- **Model output is untrusted.** It is Zod-validated in the service (the JSON Schema sent upstream is only a hint), and the UI renders it as plain text nodes only, never markdown or HTML.
- **Tests** inject a `FakeLlmClient` (`tests/helpers/fake-llm.ts`) with `createTestAppWithDb(…, { llmClient })`. The fixture defaults to `null` (feature off), and `createLlmClient` returns null under `NODE_ENV=test`, so no suite can reach OpenRouter.

---

## Environment Variables

Core vars (see `.env.example` for the full, commented set):

```
DATABASE_URL=          # postgres://... or path/to/file.db or :memory:
JWT_SECRET=            # any string ≥ 32 chars (prod-enforced)
STOCK_PROVIDER=yahoo   # yahoo | alpaca | mock  (polygon is TODO, not yet wired in env.ts)
                       # `mock` is for the e2e suite and is refused in production, as are
                       # MARKET_STATUS_PROVIDER=mock and LLM_PROVIDER=mock (ADR-021)
ALPACA_API_KEY_ID=     # required if STOCK_PROVIDER=alpaca (legacy ALPACA_API_KEY read as fallback)
ALPACA_API_SECRET_KEY= # required alongside the key ID
PORT=3000
CORS_ORIGIN=           # frontend URL (e.g. http://localhost:5173)
NODE_ENV=development   # development | production | test
TRUST_PROXY=loopback   # which hops may set X-Forwarded-For; `true` is refused in prod
POSTHOG_KEY=           # PostHog project token; with POSTHOG_HOST turns on server analytics/errors/logs
POSTHOG_HOST=          # e.g. https://us.i.posthog.com
VITE_POSTHOG_KEY=      # build-time; SPA PostHog token
VITE_POSTHOG_HOST=     # build-time; normally /relay (same-origin proxy)
OPENROUTER_API_KEY=    # secret; turns on LLM stock analysis (unset = off, never a boot failure)
```

`TRUST_PROXY` decides `request.ip`, which is the key every per-route rate limit is
bucketed on. Trusting every hop (`true`) makes that value client-controlled and lifts
every cap, so `validateProductionEnv` rejects it. Accepts `false`, the
`loopback`/`linklocal`/`uniquelocal` presets, or a comma-separated IP/CIDR list; parsed
and validated at boot by `parseTrustProxy` in `env.ts`. A hop count is refused at boot:
Fastify ≥ 5.12.7 treats a numeric `trustProxy` as trusting nothing, which would put
every client behind the proxy in one rate-limit bucket.

Additional vars rarely need touching (defined in `env.ts`, most also documented
in `.env.example`): the `MARKET_*` family (hours mode, status provider, extended
hours, night session), the `STOCK_*_MS` resilience tunables (cache TTLs, rate-limit backoff,
stale-trade policy), the `LOGIN_*` family (per-account login throttle),
`PENDING_ORDERS_TICK_MS`, `PORTFOLIO_SNAPSHOT_INTERVAL_MS`, `DISCOVER_REFRESH_INTERVAL_MS`,
`WS_HEARTBEAT_INTERVAL_MS`, `WS_REVALIDATE_INTERVAL_MS`, `PRICE_POLLER_MAX_SYMBOLS`,
the `WATCHLIST_MAX_*` pair, the `LIMITS_*` policy and `LIMIT_*` per-user limits (User Limits above),
`USAGE_FLUSH_INTERVAL_MS` / `USAGE_RETENTION_DAYS`, the `GAME_MAX_*` game bounds,
the `ANALYSIS_*` family (stock-analysis model, cache TTL, timeouts, global ceiling, retention),
`SQLITE_BUSY_TIMEOUT_MS`, `LOG_VERBOSE`, and the `OTEL_*` family. `env.ts` is the source of truth
for the full set.

**Live-editable options (`/admin/config`).** `env.ts` exports two objects: `env` (read once at
startup) and `liveBootConfig` (boot values of options an admin may override at runtime). Live
options are not on `env`, so `env.KEY` for one is a type error — read it through the
`ConfigReader` that `buildApp` passes in (`config.get('KEY')`), never by importing
`liveBootConfig` (a lint rule allows that only in `config/runtime-config.ts`). Each app owns one
`RuntimeConfig`; `ConfigOverridesService` loads persisted overrides (`system_settings` rows keyed
`config.override.<KEY>`) into it at boot, before any worker starts, and they win over the
environment until reset. Every option has a descriptor in `config/registry.ts`; its `satisfies`
clause fails typecheck if one is missing or has the wrong mutability.

To make an option live: move it from `env` to `liveBootConfig`, switch its descriptor to `live`
with a `min`/`max`, and give each consumer the compiler then flags a `ConfigReader` parameter.
Read it per use, never once at construction. Secrets are never live. Override bounds are
deliberately tighter than env parsing. In tests, simulate the host's environment with
`createTestApp(provider, status, { runtimeConfig: RuntimeConfig.fromEnvironment({ KEY: v }) })`
and an admin override with `config.set` — never by mutating `env`.

---

## Running Locally

```bash
# Requires Node ≥ 26 (engines) and pnpm 11
# Start PostgreSQL (optional — use SQLite if you don't want Docker)
docker-compose up -d db

# Install all packages
pnpm install

# Start everything (server + frontend in parallel).
# Runs scripts/bootstrap-dev.mjs first — auto-creates .env from .env.example
# and fills in a random JWT_SECRET if the placeholder is present. It then builds
# @markettrader/shared before the parallel start: the server imports the built
# package, and on a fresh checkout it would otherwise start before `tsc --watch`
# has written it, crash, and not be restarted.
pnpm dev

# Or run a single package
pnpm --filter server dev
pnpm --filter frontend dev

# The server's `dev` script runs `tsx watch` through scripts/dev-server.mjs, not directly.
# Under `pnpm -r --parallel` stdin is a pipe that `tsx watch` reads, and on Windows the
# server then freezes at load, silently, as soon as any ES module imports `node:process`.
# Keep the launcher; tests/dev-server-launcher.test.ts reproduces the hang.

# Tests / typecheck / lint (root-level, runs across all packages)
# Note: `pnpm test` and `pnpm typecheck` build @markettrader/shared first.
# Running `pnpm --filter server test` directly can fail on stale shared types —
# run `pnpm build:shared` first, or just use the root script.
# CI runs `pnpm test` on Linux, Windows and macOS, so a test must not assume one
# system's paths, line endings or process behaviour. Typecheck, lint and the e2e
# suite run on Linux only.
pnpm test
pnpm typecheck
pnpm lint

# Starts the real `pnpm dev` and waits for /api/health to answer through Vite.
# Needs ports 3000 and 5173 free. CI runs it on Linux, Windows and macOS, because
# no test launches the app the way a developer does.
pnpm smoke:dev

# Frontend Playwright e2e (starts its own API + Vite servers; see End-to-End Tests)
pnpm --filter frontend e2e

# Drizzle
pnpm --filter server db:generate   # generate migration from schema changes
pnpm --filter server db:migrate    # apply migrations
pnpm --filter server db:studio     # open Drizzle Studio
```

---

## End-to-End Tests

`packages/frontend/e2e` drives the real SPA against the real server (ADR-021, `docs/design.md` →
End-to-end tests). CI runs it on every pull request. A change to anything a player can see or do
needs a spec there, in the same PR.

- **Act through the browser.** A spec performs the player's action in the UI and asserts what the
  page shows. API calls are for setup only (`makeGame`, `joinAs`, `placeOrder`). A test that buys
  through the API and checks the response belongs in the server suite.
- **Steer the world, don't wait for it.** Prices, the market session and the LLM are mocks under
  the e2e server. Use `world.setPrice` / `world.setMarketState` / `world.queueAnalysis` and
  `serverConfig.set(KEY, value)` from `e2e/fixtures/base.ts`. All four undo themselves after the
  test, so never reset them by hand and never leave state for the next spec.
  `world.setMarketState` starts the session at that moment, and `world.setPrice(symbol, price,
  'REGULAR')` names the session a price was printed in: that is how a spec shows an order waiting
  for its stock to trade after hours. A price set without a session reads as just printed.
- **Use the locators in `e2e/fixtures/arena.ts`** (`panel`, `holdingRow`, `tradeDialog`, `toast`,
  ...) and add to them, so a markup change is fixed in one place. Prefer roles and accessible
  names. `toast()` exists because a toast behind an open dialog is `aria-hidden`.
- **No `test.skip`, `test.fixme` or `waitForTimeout` as a wait.** If the setup a spec needs is
  refused, that is a failure. Wait on what the page shows. The two real delays are the 5 s price
  push and the 1 s leaderboard throttle: give those assertions a longer `timeout`.
  (`waitForTimeout` is acceptable only to show that something did *not* happen.)
- **A user limit needs limits on.** The e2e server runs with `LIMITS_ENABLED=false`. Create the
  accounts first, then `serverConfig.set('LIMITS_ENABLED', true)`: every account comes from
  127.0.0.1, so a registration after that point is already past the per-network cap.
- **Script only request-scoped LLM errors** (`UPSTREAM_ERROR`, `REFUSED`, `TIMEOUT`,
  `INVALID_OUTPUT`). A feature-scoped one (`AUTH`, `NO_CREDITS`, ...) trips the breaker and takes
  stock analysis down for the specs that follow. Use a fresh symbol per analysis test: results are
  cached per symbol for a day and shared by every user.
- **The mocks are refused in production.** `validateProductionEnv` rejects `mock` for
  `STOCK_PROVIDER`, `MARKET_STATUS_PROVIDER` and `LLM_PROVIDER`, and the `/__e2e/*` routes are
  registered only when a mock backend is running. Keep both: the routes change prices.
- `e2e` has its own `tsconfig.json` and is part of `pnpm typecheck` and `pnpm lint`.

---

## Benchmarks

`pnpm bench` times in-process code with Vitest's bench mode (`packages/server/bench`,
`packages/frontend/bench`); `pnpm bench:load` starts a real server process and loads it with
autocannon (HTTP) and `ws` (sockets) from `packages/server/bench/load` (ADR-024,
`docs/benchmarks.md`). Run them before merging a change to the database client, an order path,
the price poller or the leaderboard — nothing else will notice a slowdown.

```bash
pnpm bench                      # every in-process benchmark; `pnpm bench trading` filters by file
pnpm bench:load                 # every load scenario; `--scenario mixed-play`, `--list`
pnpm bench --save main          # keep a labelled result (bench-results/, gitignored) ...
pnpm bench --compare main       # ... and show a later run against it. Same flags on bench:load
pnpm bench:smoke                # what CI runs: everything once, no timings compared
```

- **Seed in a file-level `beforeAll`**, once for the file's one database; `describe` only groups
  rows. (Vitest 4 ran no hook declared inside a `describe`. Vitest 5 does, as a row is a test.)
- **A row is `bench(name, fn, benchOptions())` from the package's own helper**
  (`bench/helpers/bench.ts`, `frontend/bench/bench.ts`), never Vitest's `bench` fixture used
  directly. In Vitest 5 a benchmark runs inside a test; the helper is that test, so a row that
  throws fails the run. It also makes tinybench's "is this function async?" call itself, awaited:
  tinybench 6 makes it without waiting, and the stray call overlaps the timed ones (two write
  transactions: `SQLITE_BUSY`). `scripts/bench.mjs` fails a test in a bench file that timed
  nothing, and prints the `--compare` table — Vitest 5 has no compare mode.
- **Never time a refusal.** A DB or HTTP benchmark checks its result and throws (`injectOk` takes
  the expected status); a load scenario fails on any error or non-2xx response. A route that
  starts answering 4xx is otherwise reported as a speed-up.
- **Use the production client.** `openBenchDb` returns the `db` singleton on a fresh SQLite file
  per bench file (`BENCH_DATABASE_URL` for Postgres). Seed through `seedWorld`, which goes through
  the real services, so the single-writer rules for cash and holdings hold here too.
- **Sizes and timings go through `benchOptions()` and `sized(full, smoke)`**, or the smoke pass
  seeds the full dataset and CI's job times out.
- **CI compares no timings**, and must not start to: a shared runner's noise is larger than the
  regressions worth catching. Figures compare two builds on one machine; the load server runs with
  logging, rate limits and real upstreams off, so they are not production capacity either.
- A change to anything a benchmark calls keeps that benchmark working in the same PR;
  `pnpm bench:smoke` is the check.

---

## Business Rules (do not violate)

1. Market orders fill immediately at the last fetched price (no order book). Limit/stop/bracket
   orders rest as `working` rows (placed by `services/working-order.ts`); orders placed while the
   market is closed — or while its status cannot be read — are `pending` (placed by
   `services/pending-trade.ts`) and settle at next open. Everything after placement is one module
   for both: `cancelOpenOrder`, the pending-orders sweep (`sweepOpenOrders`), expiry and the
   game-end cancel live in `services/order-lifecycle.ts`, and "open" is defined once, in
   `services/open-order.ts` (`orderIsOpen`) — never spell `['pending', 'working']` again.
   Outside the regular session a fill needs a price printed in the session that is open
   (`hasSessionPrice`, `services/trading-hours.ts`): never fill a pre-market, after-hours or night
   order at the last regular close. One schedule decides the session — `sessionWindowAt` in
   `services/market-calendar.ts` (ADR-025); do not add a second clock. The gate takes the session's
   start from the market status (`sessionStart`), never from the clock. `MARKET_HOURS_INCLUDE_OVERNIGHT`
   stays off while the price source has no night prices (Yahoo has none)
   A bracket leg's fill cancels its sibling inside the fill's transaction, whoever fills it.
   A stop or stop-limit is placed only where it can rest: a buy stop above the quote, a sell stop
   below it (422 `INVALID_ORDER` otherwise, and when there is no quote to judge it against)
2. No short selling — players can only sell shares they own
3. No fractional shares — quantity must be a positive integer ≥ 1
4. Buy requires `quantity × price ≤ cashBalance`
5. Trades only accepted when `game.status === 'active'`. An ended game holds no open orders: ending
   it cancels them (`GAME_ENDED`), releasing their cash and shares, and the pending-orders tick
   enforces that for any it missed. Admin force-execute is refused outside an active game
   (409 `game_not_active`) and for a bracket leg whose entry has not filled
   (409 `bracket_entry_not_filled`)
6. Portfolio value = `cashBalance + Σ(quantity × currentPrice)`, plus the cash open buy orders took
   out of `cashBalance` at placement. Shares in an open sell order never leave the holding
   (`portfolios.reserved_quantity` marks them) — never add open sells back. A holding whose quote
   cannot be fetched is carried at average cost and marked as such in the response
   (`priceStatus: 'unavailable'`); that figure is never shown as a price or used to size an order.
   The position view (`frontend/src/lib/positionView.ts`) joins a holding with its prices: of the
   live tick, REST quote, REST details and the holding's server price (received with the portfolio,
   and only when the server quoted it), the one this browser *received* most recently wins (fixed
   order breaks ties; a source passed without a time counts as oldest)
7. Leaderboard rank = descending portfolio value

**The trade dialog mirrors rules 1–4 in one place:** `frontend/src/lib/orderTicket.ts` decides how
many shares an order may ask for, what it costs, which price fields are valid and what is sent;
`TradeOrderDialog` only renders it, from the position view's price and position. A buy is sized at
the price the server reserves cash at, so a limit, stop or stop-limit buy is sized even with no
quote; a sell is estimated where it fills (a limit sell at its limit). A bracket's exits are judged
against its entry (its limit, or the quote it is placed at): take profit > entry > stop loss on a
buy, the reverse on a sell. `packages/shared/fixtures/order-reservation-cases.json` is
one table that a server route test and the ticket's test both read: a change to how the server
reserves, or to which bracket exits it accepts (`bracketExits`), updates that table, and the ticket
with it.

**Game lifecycle** (rule 5's `game.status`; `services/game-lifecycle.ts`):

- **`games.status` changes only through `GameLifecycle`.** It is derived from the dates
  (`pending` → `active` → `ended`) and written when something observes it. Routes call
  `recomputeStatus` / `recomputeStatuses`; code without the server's bus (tools) reads `statusAt`
  and writes nothing. `statusAt` compares parsed instants — Postgres returns the dates as
  zone-less text, which sorts wrongly against an ISO string.
- **A transition is a guarded write** (`UPDATE … WHERE status = <seen>`): exactly one caller wins,
  and only the winner runs the effects (`game.started`, or the finale in `finish`: cancel open
  orders, final snapshot, ranking, day-counter flush, `game.ended`). The cancel has its own error
  handling — a failure is logged and never costs the ranking or `game.ended`. Never write the status any other way, or the effects
  run twice or never.
- **The finale is delivered at most once.** It runs after the write commits, so a crash between
  the two loses it. At-least-once would need a persisted "finale done" marker; there is none.
- **The pending-orders tick sweeps statuses first** (`sweepStatuses`), so a game ends within one
  tick of its end date whether or not anyone requests it. It then cancels any order still open in
  an ended game (`cancelOpenOrdersInEndedGames`, one bounded query when there is none) — the finale
  runs at most once, so this is what makes "an ended game holds no open orders" hold. The sweep
  also bounds `games.endDate` itself (in SQL, as `sweepStatuses` compares), so no order fills past
  the end date even before the status has moved.
- **`ended` is final.** Admin force-status runs the same transition (a forced end gets its
  finale), refuses to leave `ended` (409 `game_ended`), and refuses a `pending`/`active` the dates
  would undo (409 `status_contradicts_dates`). Reset leaves the status alone.
- **A game cannot be created already over:** `POST /games` refuses an `endDate` that is not in
  the future (400). A start in the past is fine — the game starts at once.

---

## Versioning and Releases

The app has **one version**. `@markettrader/server`, `/frontend`, and `/shared` are a
changesets `fixed` group, so they always carry the same number — `packages/server/package.json`
is the canonical copy. Managed entirely locally with `@changesets/cli`; CI has no release role.

**Versioning and deploying are independent.** Cutting a version does not deploy anything, and
deploying does not change a version. That means several deploys can carry the same version
number, which is why the build stamp includes a git SHA.

```bash
pnpm changeset            # describe a change; commit the generated .changeset/*.md
pnpm changeset version    # bump all three + write CHANGELOGs, consume the changesets
git commit -am "release: vX.Y.Z"
pnpm release:tag          # cuts a bare vX.Y.Z tag (not `changeset tag` — see ADR-014)
git push --follow-tags
```

- **Push before deploying.** Deployment builds from `origin`, so an unpushed version commit
  doesn't reach production.
- Never run `pnpm changeset publish` — nothing here goes to a registry.
- If `pnpm changeset version` dirties `pnpm-lock.yaml`, commit it: deployment installs with
  `--frozen-lockfile` and will fail otherwise. (`workspace:*` specifiers don't embed versions,
  so normally it doesn't.)

### The build stamp

`GET /version` → `{ version, commit, buildTime }`. Public and unauthenticated, like `/health`;
reachable at `/api/version` when the app is served behind a reverse proxy.
The shape is `VersionInfo` in `packages/shared`; the route handler is annotated with it so the
Zod schema and the shared contract can't drift.

The SPA has a matching page at **`/version`** (`pages/VersionPage.tsx`) — a public route outside
the protected block, so it stays reachable when the session is broken. It shows this bundle's
build next to the server's and names the difference when they disagree, which is the stale-cache
case behind the chunk-load error in `App.tsx`. Note `/version` on the SPA and `/api/version` on
the API are different things and do not collide.

Values are **injected at build time**, never read at runtime — `tsup` emits a flat `dist/` with
no `package.json`, and the Docker runner stage copies neither `package.json` nor `.git`.
`scripts/build-info.mjs` produces the `define` block consumed by `tsup.config.ts`,
`vite.config.ts`, and `vitest.config.ts`.

When adding a consumer, import `buildInfo` from `src/build-info.ts` rather than referencing the
`__APP_VERSION__` globals directly — the server module wraps them in a `typeof` guard because
`tsx watch` has no define step and a bare reference throws there. Current consumers:
`routes/version.ts`, `plugins/swagger.ts`, `observability/otel.ts`,
`observability/telemetry.ts`, and the frontend's `main.tsx`,
`observability/otel.ts`, and `lib/posthog.ts`.

---

## Observability

Traces, metrics, and logs go out over OTLP to an OpenTelemetry Collector (ADR-015).
All of it is off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set, so a build with no collector
configured emits nothing and costs nothing. `docs/observability.md` is the metric catalogue
and the guide to what is instrumented.

The local Grafana LGTM stack and the provisioned dashboards are **not in this repo** — they
live with the deployment configuration, which is maintained separately. Point
`OTEL_EXPORTER_OTLP_ENDPOINT` at any OTLP/HTTP collector to see output.

Three things to know before touching this code:

- **Instrumentation is patch-free by design, not by accident.** `@fastify/otel` registers
  as a plugin and `instrumentation-undici` uses `diagnostics_channel`, so nothing needs to
  load before anything else. Adding an instrumentation that *does* patch modules would
  require a `node --import` bootstrap, and therefore a change to however the process is
  launched — which is deployment configuration, outside this repo. Prefer a manual span.
  ADR-015 has the full reasoning.
- **`@fastify/otel` must be registered before every route.** It wraps route definitions as
  they are declared, so anything registered above it is silently untraced.
- **Metric instruments are created lazily and must stay that way.** `metrics.getMeter()`
  binds to whatever provider exists at call time, and the metrics API — unlike traces —
  has no proxy that back-fills. Building them at module load makes every metric read zero
  forever. `tests/observability/telemetry.test.ts` guards this.

Adding a metric: define it in `observability/telemetry.ts` and record at the call site.
Keep symbols off metric attributes (unbounded cardinality) — they belong on spans.

The browser sends telemetry to a relative `/otel` path. In dev that is the `/otel` rule in
`packages/frontend/vite.config.ts`; in a deployed environment the reverse proxy needs an
equivalent route to the collector.

### Request logs

- **One record per request**, from `RequestLogController` (`observability/request-log.ts`), which
  `buildApp` passes to Fastify as `logController`: "request completed" carries `req` beside `res`.
  `LOG_VERBOSE=true` swaps in Fastify's stock controller (two records per request). Change what is
  logged per request there, never with the deprecated `disableRequestLogging` or an `onResponse` hook.
- **What `req` and `res` contain is `requestLogSerializers`**, which `buildApp` adds to whatever
  `logger` it is given. Never add a header: a WebSocket upgrade carries the access token in
  `Sec-WebSocket-Protocol`. A new field that names a person goes in `docs/pii-inventory.md`.
- **An accepted WebSocket upgrade never reaches `requestCompleted`** (the reply is hijacked), so it
  is logged on arrival as "websocket upgrade". Remove that and a socket connecting leaves no trace.
- **The dev printer is `packages/server/scripts/pretty-log.mjs`**, a pino transport around
  `pino-pretty`. It is plain JavaScript on purpose: pino runs a transport in a worker thread, passes
  it only serializable options, and loads a `.ts` target only through ts-node. `pnpm smoke:dev` is
  what proves the worker can load it. `docs/observability.md` has the record's fields.

### PostHog (ADR-016)

- **Unset means off, never a throw** — on both sides, like `OTEL_EXPORTER_OTLP_ENDPOINT`. It is
  also always off under `NODE_ENV=test` and Vitest, so suites never post to the real project.
- **Business events are captured server-side**, in the one `EventBus` subscriber in
  `observability/analytics.ts`, with `distinctId = users.id`. A new product event that
  corresponds to a domain event goes there, not in a component. Client-side `capture` is for what
  only the browser knows (UX actions, order *placement*).
- **Frontend code imports `@/lib/posthog`, never `posthog-js`.** The facade lazy-loads the SDK
  (~100 kB gzip) after first render and buffers calls until then. Read the enabled flag from
  `lib/posthogConfig.ts`, which does not import the SDK.
- **The browser reaches PostHog via the same-origin `/relay` proxy** (Vite in dev, nginx
  deployed), so the CSP stays `'self'`. Don't add PostHog origins to the CSP.
- **Server logs go to PostHog through their own pino target** (`observability/log-transports.ts`)
  with `POSTHOG_LOG_LEVEL_MIN` (default `warn` — PostHog bills by volume).

---

## Code Scanning (CodeQL)

Many rules in this file are also enforced as custom CodeQL queries in `.github/codeql/markettrader-queries`
(ADR-017; catalogue in `docs/codeql.md`). If you change one of those rules here, update its query too.
When a PR gets an alert, fix the code. Change the query only if the alert is a genuine false positive, and add a fixture for that case.
- Fixtures go at repo-shaped paths inside the test dir (`markettrader-tests/<group>/<Query>/packages/server/src/...`):
  the queries scope by path suffix, so a fixture anywhere else is silently out of scope.
- Run `gh codeql test run .github/codeql/markettrader-tests` after any query change, and read every
  `--learn`-generated `.expected` line. A failed compile writes its errors into `.expected` and still passes.
- Known violations are left as open `warning` alerts on purpose. `error` severity is reserved for leaks and
  auth bypasses, which hold today.

---

## Key Documents to Read

- `docs/technical-decisions.md` — before suggesting a library or architectural change
- `.changeset/README.md` — the release flow in short form
- `docs/design.md` — before adding any new entity, endpoint, or feature
- `docs/observability.md` — the metric catalogue and what is instrumented
- `docs/pii-inventory.md` — every piece of personal data stored; update it when you add one
- `docs/codeql.md` — the invariant queries, their status, and how to write one
- `docs/benchmarks.md` — what each benchmark and load scenario measures, and how to compare two builds
- `docs/superpowers/specs/2026-05-08-markettrader-design.md` — the initial full spec

---

## Deployment

| Environment | Command |
|---|---|
| Local (SQLite) | `DATABASE_URL=./dev.db pnpm --filter server dev` |
| Local (Docker PG) | `docker-compose up` |
| Production | Docker: `Dockerfile.server` + Nginx for frontend static files |
| AWS | Single EC2 instance (t3.micro/small), Docker Compose, Nginx reverse proxy |

`docs/deployment.md` covers the Docker/Postgres path end to end.

**Production deployment configuration is maintained outside this repo.** Nothing here
provisions a host, installs a service manager, or configures a reverse proxy. Three consequences
worth remembering when changing code:

- `nginx.conf` in this repo is the **container** config, baked into `Dockerfile.frontend`. It
  is not what any non-Docker deployment serves.
- A change that needs a new proxy route, a new environment variable, or a different process
  launch does not ship by editing this repo alone. Call it out explicitly in your summary so
  the deployment side gets updated too.
- `request.ip` drives the privileged-IP allowlist and every per-IP limit, so `TRUST_PROXY` on the host must
  match the real proxy hop. Changing the proxy topology is a limits change too.

# General instructions

- When asked to start on a new feature or bugfix, prefer using worktrees.