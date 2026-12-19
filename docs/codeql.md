# CodeQL invariant queries

`.github/workflows/codeql.yml` runs GitHub's `security-extended` suite plus the project's own
query pack, `markettrader/invariants`. The custom queries turn rules from `CLAUDE.md` and the
business rules into checks: each one fails loudly when code drifts from an invariant that tests
don't naturally cover. Results show up in the repository's Security tab and as PR annotations.

## Layout

```
.github/codeql/
  codeql-config.yml           ← suites + paths (packages/*/src only — tests, tools, e2e are not scanned)
  codeql-workspace.yml        ← lets the test pack resolve the query pack locally
  markettrader-queries/       ← the pack (markettrader/invariants)
    lib/MarketTrader.qll      ← shared vocabulary: file scopes, log/analytics/response/span/metric sinks, routes
    <group>/<Query>.ql        ← one query per invariant; <group>/<Group>Lib.qll for group helpers
  markettrader-tests/         ← query tests (markettrader/invariants-tests)
    <group>/<Query>/          ← <Query>.qlref, <Query>.expected, fixtures at repo-shaped paths
```

Groups: `secrets` (credential and PII flows), `dataflow` (money, metrics, trade inputs),
`ws-auth` (WebSocket and route-auth structure), `business` (DB and business-rule structure),
`bootstrap` (app wiring and observability), `restrictions` ("X only in file Y").

## Severity policy

- `error` (with `@security-severity`): a credential or secret leak, an auth bypass, or a
  DOM-injection sink. All of these hold today, so any new alert at this level is a regression
  and fails the code-scanning check.
- `warning`: business-rule and structural invariants, including every invariant with a known
  violation in the code today. Warnings annotate the PR without failing the check.

Known violations are left in place on purpose; they are tracked as open alerts, not fixed in
this pass.

## Running locally

Install the CLI once with `gh extension install github/gh-codeql`, then:

```bash
gh codeql pack install .github/codeql/markettrader-queries
gh codeql pack install .github/codeql/markettrader-tests

# Query tests (what CI runs before analysis)
gh codeql test run --threads=0 .github/codeql/markettrader-tests

# Full analysis of the working tree
echo 'paths: [packages/server/src, packages/frontend/src, packages/shared/src]' > /tmp/paths.yml
gh codeql database create /tmp/mt-db --language=javascript --source-root=. --codescanning-config=/tmp/paths.yml --overwrite
gh codeql database analyze /tmp/mt-db .github/codeql/markettrader-queries --format=csv --output=/tmp/mt.csv
```

## Writing a query

- Fixtures must sit at **repo-shaped paths inside the test directory**
  (`markettrader-tests/<group>/<Query>/packages/server/src/routes/auth.ts`). The shared
  library scopes everything by path suffix, so a fixture at the test root is out of scope and
  the test silently passes with no results.
- A fixture file with no `import`/`export` is a script: its top-level `const`s are globals that
  data flow does not track. Add `export {}`.
- Read every line of a `--learn`-generated `.expected`. When a query fails to compile, `--learn`
  writes the compiler errors into `.expected` and still reports PASSED.
- Do not `extends DataFlow::PropRead` (it is abstract); use
  `extends DataFlow::Node instanceof DataFlow::PropRead`.
- Compile errors surface among many `overlay[...]` lines from `codeql/javascript-all`; filter
  them out with `grep -v 'overlay\['` to see the real error.
- Before trusting a zero-result query, drop its allowlist or guard in a scratch copy and confirm
  the legitimate sites appear. A sink that matches nothing also returns zero results.

## Catalogue

Status is from a run of the whole pack over `packages/*/src` (the "Running locally" commands) on
the `explore/server-finish` branch: 28 results in all, every one listed below. "Holds" means zero
results. Re-run the whole pack and update this table when a change moves a count.

### secrets

| Query id | Invariant | Status |
|---|---|---|
| `access-token-leak` | Access/refresh tokens travel only in the Authorization header, the WS subprotocol offer, the refresh cookie or the auth response — never logs, telemetry, close reasons, URLs, web storage or the `handleProtocols` echo | Holds |
| `secret-env-leak` | `JWT_SECRET`, Alpaca keys, `OPENROUTER_API_KEY`, `POSTHOG_KEY`, `DATABASE_URL` reach only their consuming client | Holds |
| `plaintext-password-leak` | Passwords reach only argon2 (and the seeded admin password only its one `console.log`) | Holds |
| `refresh-token-leak` | The refresh token is delivered only via `setCookie('refreshToken', …)` | Holds |
| `refresh-cookie-not-httponly` | The refresh cookie is set with `httpOnly: true` | Holds |
| `refresh-cookie-read-outside-auth` | Only `routes/auth.ts` reads `request.cookies.refreshToken` | Holds |
| `pii-in-telemetry` | Usernames/emails/passwords stay out of logs, analytics, span and metric attributes. Exception: the `username` trait of a frontend `identify(id, traits)` call — the PostHog person profile carries it deliberately | 1: `routes/auth.ts` failed-login log |
| `unbounded-input-to-log-or-map` | Request strings with no Zod length bound are not logged or used as long-lived Map keys | 4: login `username` (no `.max()`) |

### dataflow

| Query id | Invariant | Status |
|---|---|---|
| `unbounded-metric-attribute` | Metric attribute values come from a closed set | 1: `tradesRejected` `reason` from the error string |
| `decimal-column-without-number` | Postgres decimal reads go through `Number()` before math, comparisons, responses, events or audit rows | 7, all in admin routes |
| `unguarded-quote-price` | Providers return only prices checked to be positive | 2: Yahoo `getQuote`/`getQuotes` |
| `executed-at-from-request` | `executedAt` never comes from request input | Holds |

### ws-auth

| Query id | Invariant | Status |
|---|---|---|
| `ws-listener-after-await` | WS handlers, and server functions with a `ws` `WebSocket` parameter, attach `close`/`error`/`message` to it before their first `await`; a handler hands its socket to such a function before its own first `await` | Holds |
| `route-missing-auth` | Non-public routes attach `authenticate`/`requireAdmin` | Holds |
| `admin-route-without-require-admin` | `/admin` routes use `requireAdmin` | Holds |
| `request-user-without-auth` | `request.user` is read only behind an auth hook | Holds |
| `jwt-verify-without-type-check` | Every JWT verify result is checked against its `type` claim | Holds |
| `refresh-type-outside-auth` | Only the refresh route and the token helpers compare against `REFRESH_TOKEN_TYPE` | Holds |
| `ws-close-code-literal` | Close codes are named constants | Holds |
| `close-code-number-outside-constants` | 1008/4400 literals appear only in the two constants modules | Holds |
| `invalid-frame-code-outside-message-listener` | 4400 is sent only from a `message` listener | Holds |
| `ws-message-handler-unguarded` | `message` listener bodies are wrapped in try/catch | Holds |
| `ws-send-outside-try` | Server `socket.send` sits in a try block | Holds |
| `route-input-without-schema` | Routes reading params/body/query declare the matching schema key | Holds |

### business

| Query id | Invariant | Status |
|---|---|---|
| `absolute-balance-write` | `cashBalance`/`quantity`/`reservedQuantity` updates are relative `sql` expressions. Allowlisted: the two named absolute writes in `services/cash.ts`, each only for its own parameter written as passed — `setCashBalance` (`value`) and `resetGameCash` (`startingBalance`) — and the one-time reserved-quantity conversion | Holds (re-run with ADR-022; the pack before it reported 3 on the same code paths: the admin price edit, the admin cash route and `GameLifecycle.reset`) |
| `cash-write-outside-cash-module` | Every update of `gamePlayers.cashBalance` is in `services/cash.ts` (ADR-022); a seat's first balance is an insert and not covered | Holds |
| `balance-write-outside-transaction` | Cash/holding writes run on a transaction handle | Holds (the creator seat is inserted in the game's transaction, in `GameLifecycle.create`) |
| `open-order-cap-missing` | Working/pending inserts sit behind `assertOpenOrderCapacity` (the resolved `openOrders` limit) | Holds |
| `direct-pending-cancel` | No update flips an open (pending or working) trade to `cancelled` outside `services/order-lifecycle.ts` (whose `cancelOpenOrder` releases cash *and* shares and cascades to bracket legs) and `services/open-order.ts` (the OCO sibling cancel; legs hold nothing) | Holds |
| `audit-outside-mutation-transaction` | `recordAdminAction` runs in the mutation's transaction | 6: five admin achievement routes, the admin bulk cancel (the admin trade cancel and force-execute write theirs in the change's transaction) |
| `fill-ignores-end-date` | Fill/settle paths bound `games.endDate` or recompute status | Holds (the one sweep, `sweepOpenOrders`, bounds `games.endDate` in SQL; the pack before it reported 2, on the two loops it replaced) |
| `valuation-adds-back-open-sells` | A valuation never adds quantity × price for open orders: an open sell's shares are still in `portfolios` (ADR-020) | Holds |
| `portfolios-write-outside-holdings` | Every insert/update/delete on `portfolios` is in `services/holdings.ts` (or the one-time conversion) | Holds |
| `unbounded-quote-fan-out` | No per-item `getQuote` loops or unbounded `Promise.all` maps | 2: `loadPlayerPortfolio`, indices broadcaster (the order sweep quotes through `getQuotes`, at most `PRICE_POLLER_MAX_SYMBOLS` per tick) |

### bootstrap

| Query id | Invariant | Status |
|---|---|---|
| `plugin-order` | `registerWebsocket`/`registerOtel` precede every route mount in `buildApp` | Holds |
| `unpaired-background-start` | Every start in `buildApp` (worker, poller, heartbeat, `obj.start()`, `setInterval`) is stopped from `onClose`, or returned (or released by the returned handle) from a factory handed to a `BackgroundWork`'s `add` — whose own `start()` must then be stopped from `onClose` | Holds |
| `uncleared-set-interval` | Other server `setInterval`s are unref'd or cleared | Holds. Superseded by `bare-set-interval` everywhere but `workers/interval-worker.ts`, which that query exempts and this one still checks (the runner's own timer) |
| `bare-set-interval` | No `setInterval` (global, `globalThis`, or from `timers` / `timers/promises`) anywhere in `packages/server/src` outside `workers/interval-worker.ts`: every loop is a `BackgroundWork` job | Holds |
| `eager-metric-instrument` | Meters and instruments are never created at module load | Holds |
| `span-not-ended` | Span callbacks end the span in `finally` and record failures in `catch` | Holds |
| `high-cardinality-span-name` | Span names carry no request input, symbols or ids | Holds |

### restrictions

| Query id | Invariant | Status |
|---|---|---|
| `jwt-sign-outside-plugin` | Tokens are minted only in `plugins/jwt.ts` | Holds |
| `password-hash-lib-confinement` | argon2 only in the three auth files; no bcrypt | Holds |
| `process-env-outside-env-module` | `process.env` is read only in `env.ts` | 1: `providers/factory.ts` `MOCK_PRICES` |
| `posthog-js-import-confinement` | `posthog-js` only in frontend `lib/posthog.ts` | Holds |
| `posthog-node-confinement` | `posthog-node`, `capture`, `captureException` only in their observability modules | Holds |
| `vite-env-read-confinement` | `VITE_POSTHOG_*`/`VITE_OTEL_*` each read in one module | 4: `lib/clientBuildConfig.ts` (the build-config listing reads all four) |
| `stock-data-library-confinement` | Market-data libraries only under `providers/` | Holds |
| `server-outbound-http-confinement` | Raw outbound HTTP only in `providers/` and `observability/` | Holds |
| `llm-sdk-confinement` | LLM SDKs (`@openrouter/sdk`, `openai`, `@anthropic-ai/sdk`) only under `providers/llm/` | Holds |
| `otel-import-confinement` | OTel SDK packages only in `observability/otel.ts` | Holds |
| `frontend-otel-static-import` | The frontend OTel module is only loaded with dynamic `import()` | Holds |
| `build-global-confinement` | Build-time globals only in `build-info.ts`, behind `typeof` on the server | Holds |
| `raw-sql-outside-allowlist` | No raw SQL beyond the connection PRAGMAs in `db/index.ts` and the SQLite driver adapter (`db/sqlite-client.ts`) | Holds |
| `server-math-random` | No `Math.random` on the server | Holds |
| `frontend-dangerous-dom-api` | No HTML-injection DOM APIs; `_blank` links carry `noopener` | Holds |

## Known limits

- `ws-listener-after-await` recognises a socket receiver other than a route handler only by a
  parameter annotated with `ws`'s `WebSocket` type in server code; an unannotated parameter is not
  checked. A late hand-off (`await` before `sessions.accept(socket, …)`) is caught only when the
  call resolves to its callee in the call graph.
- `jwt-verify-without-type-check` checks that a `type` comparison exists in the same function,
  not that it runs before the claims are used.
- `plugin-order` recognises route-mounting helpers by name (`registerSwagger`,
  `registerAdminGuard`); a new helper that mounts routes must be added to its list.
- `unguarded-quote-price` does not see a positivity guard hidden inside a helper function.
- `decimal-column-without-number` does not model `.returning({...})` projections or relational
  `with:` nesting (neither exists today).
- `balance-write-outside-transaction` and `audit-outside-mutation-transaction` judge a helper that
  takes a handle by its callers under `packages/server/src/` only. A test may pass a helper any
  handle it likes; the analysis also cannot see a transaction opened through a test's own wrapper.
- `valuation-adds-back-open-sells` matches a `+=` (or a `reduce` summand) of `quantity * price`
  over the rows of an open-order query. A product stored in a variable first and added afterwards
  is not matched.
- `portfolios-write-outside-holdings` is a path rule: it trusts `services/holdings.ts` to keep the
  reservation invariant, which the server suite checks (`expectReservationInvariant`).
- The header-redaction gap is not expressible as a query: pino's `redact` list lacks
  `sec-websocket-protocol`, which is harmless only while no serializer logs request headers.
