# Benchmarks

Two suites answer "did this change make the app faster or slower?" (ADR-024):

| Command | What it measures | Tool |
|---|---|---|
| `pnpm bench` | One function, service, route or worker tick at a time, in process | Vitest bench |
| `pnpm bench:load` | A real server process under concurrent HTTP requests and open sockets | autocannon, `ws` |

Both exist to **compare two builds on one machine**. Neither gives a capacity figure for
production: the load server runs with logging, rate limits and user limits off, and with mock
stock, market and LLM backends.

Run them before merging a change to the database client, an order path, the price poller, the
leaderboard or a snapshot. CI does not time anything (see [CI](#ci)), so nothing else will notice
a slowdown.

## Running

```bash
pnpm bench                       # every in-process benchmark, server then frontend
pnpm bench trading               # only bench files whose path contains "trading"
pnpm bench:load                  # every load scenario
pnpm bench:load --list           # the scenarios and what each does
pnpm bench:load --scenario mixed-play,trade-market
pnpm bench:smoke                 # everything once, as CI runs it
```

A full `pnpm bench` takes several minutes and `pnpm bench:load` about five. Close what you can
first: another busy process on the machine moves every number.

Load options: `--duration <seconds>` (default 10, per scenario), `--connections <n>` (default 20,
each a different logged-in player), `--sockets <n>` (default 200, for the WebSocket scenarios).

### Comparing two builds

```bash
git switch main
pnpm bench --save main           # writes bench-results/server-main.json and frontend-main.json
pnpm bench:load --save main      # writes bench-results/load-main.json

git switch my-branch
pnpm bench --compare main        # after each suite, every row beside the saved run, with its change
pnpm bench:load --compare main
```

`bench-results/` is gitignored. An unlabelled run is kept as `…-last.json`. The in-process
comparison is printed by `scripts/bench.mjs` from the two result files (Vitest 5 has no compare
mode): operations per second in the saved run and in this one, and the change between them, where
a positive change is faster.

**Measure the noise before you believe a difference.** Save a run, then compare the *same* build
against it. Whatever change that reports is the noise floor on your machine today. It is larger than
`rme` suggests: two runs of one build on a Windows desktop differed by 10 % on most database-bound
rows and by up to 25 % on some, and by 10–15 % on load scenarios' requests per second. For a
comparison that matters, save three runs of each build and compare their medians; a difference
counts only when the two builds' ranges do not overlap.

### Postgres

Both suites use a fresh SQLite file by default. Point them at Postgres with
`BENCH_DATABASE_URL=postgres://…`. Use a database you can afford to fill: every bench file seeds
its own users and games into it, and nothing is cleaned up.

### Reading the output

Vitest prints each row under its group, with its own header line. `hz` is operations per second, the time columns are
milliseconds per operation, `rme` is the relative margin of error, and `samples` is how many
iterations were timed. A row named "(1,000 calls)" loops a sub-microsecond function 1,000 times
per iteration, because one call is shorter than the runner's own clock reads; divide its mean by
1,000.

The load runner prints requests per second and latency percentiles for each HTTP scenario.
autocannon reports latency in whole milliseconds, so a fast route reads `0`; compare its `req/s`
instead. Each WebSocket scenario prints its own metrics.

## What is measured

### Server, in process (`packages/server/bench`)

| File | What it times |
|---|---|
| `db/client.bench.ts` | The production database client alone: a read, a write, and transactions of one read, two writes, ten writes, and one rolled back. The direct measure of a change to `src/db`. |
| `services/trading.bench.ts` | `executeTrade`, placing and cancelling a resting and a queued order, the order sweep over resting orders that do not trigger, and day-order expiry. |
| `services/standings.bench.ts` | `computeLeaderboard` and `loadPlayerPortfolio` at several sizes, `recordSnapshot`, leaderboard history, and listing a player's open orders. |
| `services/game-lifecycle.bench.ts` | Status recomputation and the status sweep with nothing to move, the ended-game order cancel with nothing to cancel, and the Discover and achievement reads. |
| `services/pure.bench.ts` | Functions with no database: position replay, cost basis, order validation, the sweep rotation, the market calendar, `lttb`, and the stock-analysis feature and prompt builders. |
| `auth/auth.bench.ts` | argon2 hash and verify as the routes call them, signing and verifying tokens, the failed-login tracker, what `authenticate` adds to a request, and the login and refresh routes. |
| `limits/limits.bench.ts` | `LimitResolver.resolve` for each kind of subject, the sliding-window counter, the usage tracker, the CIDR allowlist, `KeyedLock` and `RuntimeConfig.get`. |
| `routes/http.bench.ts` | The whole route stack through `app.inject` (hooks, auth, validation, handler, serialisation) with no network: the public, player and admin reads, a market buy with achievements on and off, a limit order placed then cancelled, a watchlist item added then removed. |
| `providers/providers.bench.ts` | The quote cache on a hit and on a miss, batched quotes, history, search and details, cached market status, and the stock-analysis routes on a cached and on a new symbol with a scripted model. |
| `ws/ws.bench.ts` | The socket registries with fake sockets: a broadcast to 10, 100 and 1,000, a filtered price broadcast, `sendToPlayer`, add and remove, and one `pollPrices` tick with quotes cached and expired. |
| `workers/workers.bench.ts` | One tick of each background worker: pending orders, portfolio snapshot, usage rollup, Discover, and the analysis prune. |

### Frontend, in process (`packages/frontend/bench`)

Logic only, in Node. Nothing is rendered and no browser runs.

| File | What it times |
|---|---|
| `positionView.bench.ts` | Choosing a market price among its sources, the position view, and valuing a portfolio of 5, 30 and 100 holdings. |
| `orderTicket.bench.ts` | `evaluateOrderTicket` for every order type, the whole shared reservation table, and the position projections. |
| `liveStore.bench.ts` | `applyPriceUpdate` with the tick history full, and a `price_update` frame from its JSON text to the store. |
| `gameEvents.bench.ts` | `applyGameEvent` on a real `QueryClient`: a leaderboard of 10, 50 and 200 entries, the viewer's own trade and portfolio events, and `classifyClose`. |
| `chartData.bench.ts` | Bars to candles, line points and volume at 1,000 and 5,000 bars, folding a live tick in, and trade markers. |
| `leaderboard.bench.ts` | `analyseHistory`, `deriveStats`, `buildFieldEnvelope` and `groupTrades` on 50 players. |
| `format.bench.ts` | The formatters, `cn`, the Discover helpers and the invite-code parser. |

Not covered: React rendering, `ReconnectController` and `openLiveSocket` (they are driven by
timers and a socket; there is no call to time).

### Load scenarios (`packages/server/bench/load`)

The runner seeds a database (one game, at least 200 players with holdings, trade history, resting
orders and snapshot history), starts `src/index.ts` on it as a separate process the way the
end-to-end suite does, logs players in over HTTP, and runs each scenario in turn. Each HTTP
connection is a different player, so a scenario times the route and not one player's cash row.

| Scenario | What it does |
|---|---|
| `health` | `GET /health`: the floor, with no auth and no database. |
| `auth-refresh`, `auth-login` | A token from the refresh cookie; a login (one argon2 verification each). |
| `games-list`, `game-detail`, `portfolio`, `trades-list`, `leaderboard-history`, `watchlist-read` | The reads a game page makes. |
| `quote`, `stock-search`, `stock-history` | The stock reads. |
| `watchlist-write` | Adds a watchlist item, then removes it. |
| `trade-market` | A market buy that fills at once. |
| `order-place-cancel` | Places a resting limit buy, then cancels it. |
| `mixed-play` | One player's session: mostly reads, a trade, and an order placed and cancelled. **The headline number.** |
| `ws-connect` | Opens the game sockets: handshake time, and how long until every socket is admitted and hears prices. |
| `ws-price-fanout` | Subscribed sockets across poller ticks: the time between the first and the last socket hearing one price push. |
| `ws-leaderboard-fanout` | One player trades over HTTP: the time from the request to `leaderboard_update` on the first and the last socket. |

The server sends nothing when it admits a socket, so admission is observed through the next
price push. `ws-connect`'s "all hear prices" therefore includes a wait of up to one 5-second
poller period, and reads as "admitted within one period", not as an admission latency.

## The rules a benchmark follows

- **It never times a refusal.** A DB or HTTP benchmark checks its result and throws: `injectOk`
  takes the status it expects. A load scenario fails on any connection error, any non-2xx
  response, any socket the server closed and any frame that did not arrive. A route that starts
  answering 4xx would otherwise be reported as a speed-up.
- **It seeds in a file-level `beforeAll`**, once for the file's one database. `describe` only
  groups rows. (Vitest 4 skipped hooks declared inside a `describe`; Vitest 5 runs them, as a row
  is a test, but a `beforeEach` runs once per row, before its warmup and not again before its
  timed run. A row that must reset state before both uses tinybench's `setup`.)
- **It is a row made by the package's `bench()` helper** (`bench/helpers/bench.ts` in the server,
  `bench/bench.ts` in the frontend), not Vitest's `bench` fixture used directly. Since Vitest 5 a
  benchmark runs inside a test. The helper is that test, one per row, so a row that throws fails
  its test and the run. It also finds out itself whether the function is async, with one awaited
  call after `setup`: tinybench 6 makes that call without waiting for it, and it then overlaps the
  timed calls, which fails a row that writes with `SQLITE_BUSY`. A function declared `async` is
  not called for this at all, so a row with an exact budget of calls (`join`) declares it.
- **It runs through `pnpm bench` when the exit code matters.** `scripts/bench.mjs` reads the JSON
  report and also fails on a test in a bench file that passed without timing anything.
- **Server benchmarks use the production client**: `openBenchDb()` returns the `db` singleton from
  `src/db/index.ts` on a fresh file per bench file. Data comes from `seedWorld`
  (`bench/helpers/seed.ts`), which goes through `GameLifecycle`, `executeTrade` and
  `placeWorkingOrder`, so cash and holdings keep their single writers. Backdated snapshot history
  is inserted directly, as `tools/seed-game-history` does.
- **Timings and sizes go through `benchOptions()` and `sized(full, smoke)`**, so the smoke pass
  can cut every benchmark to one iteration on a small dataset. `benchOptions()` also states the
  minimum iterations (10, after 5 of warmup): tinybench 6 would otherwise run at least 64, and a
  row that takes most of a second would last a minute.
- **A row that writes stays valid for thousands of iterations.** Seeded players have a balance
  of a billion and holdings of a hundred shares or more; writes come in pairs that undo each other
  where they can. A row whose table grows as it runs says so in a comment.

### Adding a benchmark

1. Put `something.bench.ts` under the matching directory of `packages/server/bench` or
   `packages/frontend/bench`. Copy the shape of `routes/http.bench.ts`.
2. Seed in a file-level `beforeAll`; import `bench` from the helper and pass `benchOptions()` to
   every row.
3. Make each row throw on a wrong result.
4. Run `pnpm bench <name>` and check every row has samples, then `pnpm bench --smoke <name>`.
5. Add a line to the tables above.

A load scenario is an entry in `scenarios/http.ts` (a list of requests per connection) or
`scenarios/ws.ts`, returning its metrics and its failures.

## CI

The `bench-smoke` job runs `pnpm bench:smoke`: every benchmark for one iteration on a small
dataset, every load scenario for one second with a handful of sockets. It fails when a benchmark
throws, a scenario gets an error or a non-2xx response, or the server dies. It compares no
timings, and should not start to: a shared runner's variance is larger than the regressions worth
catching.

## Known limits

- **One machine, one process each.** The load client and the server share the machine's cores.
- **A baseline from before ADR-023, on Windows.** The old SQLite client left a transaction's
  connection for the garbage collector, and the native library could then crash the process. Against
  such a build a bench worker may die (usually after printing its results, and reliably in a file
  that seeds thousands of transactions), and the load seeding process dies while exiting; the
  runner reads the manifest that process writes instead of its exit code, and says so.
- **The load client does not use `fetch`.** On Windows under Node 26 a `fetch` that reuses an idle
  connection can wait tens of seconds before the request is sent, which reads as server latency.
  Requests outside autocannon go through `bench/load/http.ts` (`node:http`).
- **Vitest's bench mode is experimental.** A Vitest upgrade needs `pnpm bench:smoke` first.
  Vitest 5 replaced the whole API (`bench` became a test fixture, the JSON output and the compare
  mode went away); the `bench()` helpers and `scripts/bench.mjs` absorbed that, and a result
  saved under Vitest 4 cannot be compared against.
- **Two concurrent `pnpm bench` runs overwrite each other's `…-last.json`**, and one may then be
  failed for the other's rows. Give each a `--save` label.
