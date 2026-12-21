# Technical Decisions — MarketTrader

This document records significant architectural and technology choices using an ADR-style (Architecture Decision Record) format. Each entry captures the decision, the alternatives considered, and the reason for the choice.

---

## ADR-001: Monorepo with pnpm Workspaces

**Date:** 2026-05-08  
**Status:** Accepted

**Decision:** Use a single Git repository with three pnpm workspace packages: `server`, `frontend`, and `shared`.

**Alternatives:**
- Separate repositories for server and frontend
- Flat folder structure without workspace packages

**Reason:** A monorepo allows the `shared` package to enforce TypeScript type contracts between server and frontend without publishing to npm. A single repo also simplifies CI and developer onboarding. pnpm workspaces were chosen over npm/yarn because pnpm is already the specified package manager and its workspace implementation has the best disk usage via hard links.

---

## ADR-002: Fastify as the HTTP/WebSocket Server Framework

**Date:** 2026-05-08  
**Status:** Accepted

**Decision:** Use Fastify v5 for the server package.

**Alternatives considered:**
- NestJS — ruled out as over-engineered for a solo/small-team project; DI overhead, slower cold starts, heavy boilerplate
- Hono — excellent TypeScript inference but `@hono/node-ws` is newer and less battle-tested than Fastify's WebSocket plugin
- Express — not TypeScript-native; no schema-based validation; no longer recommended for new projects

**Reason:** Fastify provides the best balance of performance, TypeScript support, mature WebSocket integration via `@fastify/websocket`, and ecosystem simplicity. Its plugin model (auth, JWT, CORS, rate-limiting) is well-documented and composable without framework magic.

**Key considerations for real-time use:**
- WebSocket plugin must be registered before routes
- Error handlers don't catch WebSocket errors — manual try/catch in all message handlers
- Price updates must be batched (100–500ms intervals) to avoid flooding clients

---

## ADR-003: React 19 + Vite as the Frontend Stack

**Date:** 2026-05-08  
**Status:** Accepted

**Decision:** React 19 with Vite as the build tool.

**Alternatives considered:**
- Vue 3 + Vite — better built-in reactivity for streams, but smaller financial charting ecosystem and fewer examples for trading UIs
- SvelteKit — most elegant reactivity model, but charting library maturity is behind React

**Reason:** React has the strongest ecosystem for financial dashboard UIs. TradingView Lightweight Charts, the industry-standard charting library, has first-class React examples and community wrappers. The React + Vite combination gives sub-50ms HMR. React 19 concurrent rendering handles high-frequency WebSocket updates gracefully via automatic batching.

---

## ADR-004: Drizzle ORM for Dual-Dialect Database Support

**Date:** 2026-05-08  
**Status:** Accepted

**Decision:** Use Drizzle ORM for all database access.

**Alternatives considered:**
- Prisma — ruled out because Prisma migrations are dialect-specific; switching from PostgreSQL to SQLite requires discarding migration history and re-running from scratch
- TypeORM — heavier, less TypeScript-idiomatic than Drizzle

**Reason:** Drizzle allows the same schema and query code to run against both PostgreSQL (production) and SQLite (development and testing) by switching the driver at startup based on `DATABASE_URL`. The schema is defined once in TypeScript; `drizzle-kit` generates per-dialect migrations. This makes the dev → production workflow seamless without maintaining parallel schemas.

**Driver selection pattern:**
```typescript
const db = DATABASE_URL.startsWith('postgres')
  ? drizzle(postgres(DATABASE_URL))
  : drizzle(new Database(DATABASE_URL));
```

---

## ADR-005: PostgreSQL for Production, SQLite for Development/Testing

**Date:** 2026-05-08  
**Status:** Accepted — amended by [ADR-013](#adr-013-sqlite-as-a-supported-production-database-for-self-hosted-deployments) (2026-08-12), which permits SQLite in production for single-host deployments

**Decision:** PostgreSQL is the production database. SQLite is used locally and in CI test runs.

**Reason:** PostgreSQL provides the transactional guarantees needed for financial data (concurrent trade execution, balance updates) and runs well on a $5–10/month AWS instance or as a Docker container. SQLite eliminates external database setup for local development and allows fast in-memory databases for test runs (`DATABASE_URL=:memory:`).

**Concurrency note:** File-based SQLite runs in WAL mode so readers and the single writer don't block each other — this is what lets the API and its workers keep serving while a long write job (e.g. `tools/seed-game-history`) runs against the same file. WAL is stored in the DB-file header, so it covers every connection the client opens. Writer-vs-writer contention is settled in [ADR-023](#adr-023-sqlite-transactions-run-on-a-connection-of-their-own-libsqlclient-stays-on-014): a write waits up to `SQLITE_BUSY_TIMEOUT_MS` for a lock another process holds, and two writers inside one process never wait for each other. (This note used to say the seed tool re-applied `PRAGMA busy_timeout` before each write and that the live API's writes were not covered; ADR-023 replaced both.)

---

## ADR-006: Pluggable Stock Price Provider

**Date:** 2026-05-08  
**Status:** Accepted

**Decision:** All stock price fetching is done through a `StockProvider` interface, not directly from any specific API.

**Default implementation:** Yahoo Finance (unofficial, no API key required).

**Alternatives available:** Alpaca Markets (official, free tier), Polygon.io (official, free tier has 15-min delay).

**Reason:** No single free stock data provider is ideal for all situations. Yahoo Finance has no key requirement (good for quick start) but is unofficial. Alpaca has a free tier with WebSocket streaming. The interface abstraction allows switching providers by changing an environment variable, preventing lock-in.

---

## ADR-007: JWT for Authentication

**Date:** 2026-05-08  
**Status:** Accepted

**Decision:** Username/password authentication with JWT access tokens and refresh tokens.

**Access token:** 15-minute expiry, sent as `Authorization: Bearer` header.  
**Refresh token:** 7-day expiry, stored in HttpOnly cookie.  
**Password hashing:** argon2 (preferred over bcrypt; more resistant to GPU attacks).

**Reason:** Simple username/password auth eliminates OAuth provider dependencies and is straightforward to implement and maintain. JWTs are stateless, which is important for WebSocket authentication. Refresh tokens prevent users from being logged out every 15 minutes without compromising short-lived access token security.

**Amended 2026-08-20:** the WebSocket token was originally passed as a query
parameter. It is not any more — a query string is written verbatim into
Fastify's request log and the reverse proxy's access log, which turned every
socket connection into a logged credential. The token is now offered in
`Sec-WebSocket-Protocol` and the server echoes back only a scheme marker. The
stateless-JWT rationale above is unchanged; only the transport moved.

---

## ADR-008: TradingView Lightweight Charts for Financial Visualization

**Date:** 2026-05-08  
**Status:** Accepted

**Decision:** Use TradingView Lightweight Charts as the primary charting library.

**Alternatives considered:**
- Recharts — React-native but SVG-based, degrades under high-frequency updates
- ApexCharts — cross-framework but heavier and less optimized for financial OHLC data

**Reason:** TradingView Lightweight Charts is the industry standard for web-based financial charts. It is canvas-based (high FPS, handles real-time tick data), has first-class TypeScript definitions, official React integration examples, and an `update()` API designed for streaming data.

---

## ADR-009: ShadCN/UI + Tailwind CSS for UI Components

**Date:** 2026-05-08  
**Status:** Accepted

**Decision:** Use ShadCN/UI components with Tailwind CSS for all UI elements.

**Alternatives considered:**
- Ant Design — purpose-built for data apps but opinionated styling is hard to override
- Material UI — largest install base but heavy, Google-aesthetic by default

**Reason:** ShadCN/UI provides copy-paste components with no runtime library dependency. Components live in the project and can be customized freely. Tailwind CSS enables rapid layout work without leaving TypeScript/JSX. This combination is easy for Claude Code to read and modify because there is no hidden component magic.

---

## ADR-010: React Query + Zustand for State Management

**Date:** 2026-05-08  
**Status:** Accepted

**Decision:** React Query (TanStack Query v5) for server state; Zustand for client-only state.

**Reason:** React Query handles REST request caching, refetching, loading/error states, and can be wired to WebSocket updates via `queryClient.setQueryData`. Zustand manages lightweight client-only state (current game context, UI preferences) with minimal boilerplate. This separation keeps server-originated state (prices, portfolios, leaderboards) clearly distinct from client-side UI state.

---

## ADR-011: Native WebSocket (no Socket.io)

**Date:** 2026-05-08  
**Status:** Accepted

**Decision:** Use the browser's native WebSocket API on the frontend; `@fastify/websocket` (which uses the `ws` library) on the server.

**Rationale for rejecting Socket.io:** Socket.io adds ~30KB client bundle, HTTP long-polling fallback (unnecessary for modern browsers), room/namespace concepts that add complexity not needed here. The protocol is simpler with plain WebSocket + JSON messages with an `event` field.

---

## ADR-012: Docker Compose for Local Development

**Date:** 2026-05-08  
**Status:** Accepted

**Decision:** Provide `docker-compose.yml` for local development (PostgreSQL + server). Frontend runs natively via `pnpm dev`.

**Reason:** Docker Compose gives developers a clean PostgreSQL instance without installing it locally. The frontend is excluded from Docker in dev mode to keep Vite HMR working natively. Production uses `Dockerfile.server` for the server and an Nginx container serving the built frontend static files.

---

## ADR-013: SQLite as a Supported Production Database for Self-Hosted Deployments

**Date:** 2026-08-12
**Status:** Accepted
**Amends:** ADR-005

**Decision:** SQLite is a supported production database for single-host, self-hosted deployments. PostgreSQL remains the choice for the AWS/multi-host path. `validateProductionEnv` no longer requires PostgreSQL in production; it enforces database *durability* instead.

**Context:** The intended deployment is a single host serving a long-running tournament for a few dozen players. ADR-005 assumed the production target was AWS with a managed or containerised PostgreSQL. On a single box with one operator, Postgres adds a second service to run, monitor, upgrade, and back up, in exchange for concurrency headroom this workload will not use.

**Alternatives considered:**
- **Keep the Postgres requirement, run Postgres on the VM** — correct but disproportionate: a second daemon plus `pg_dump` scheduling and role management, to serve a few dozen users whose writes are already serialised by the trade endpoint.
- **Add an `ALLOW_SQLITE_IN_PRODUCTION` opt-in flag** — rejected. It would preserve a check that no longer reflects reality and push the contradiction onto every operator as configuration.

**Reason:** At this scale SQLite in WAL mode is sufficient, and it makes the operational story markedly simpler: the database is one file, so a consistent backup is a single `VACUUM INTO` and a restore is a file swap. Point-in-time rollback — a stated requirement for a long-running competition — becomes trivial rather than a `pg_dump`/WAL-archiving exercise.

**What the validation change actually does:** The old check (`DATABASE_URL must start with postgres`) asserted a deployment *preference*, not a correctness property. It was replaced by `isDurableProductionDatabase` in `packages/server/src/env.ts`, which accepts a `postgres://` URL, a remote libsql URL, or an **absolute** path to a SQLite file, and rejects in-memory databases and CWD-relative paths. Those two rejected forms are the genuinely dangerous ones: `:memory:` discards every trade on restart, and a relative path resolves against `process.cwd()`, so launching from a different directory silently opens a fresh, empty database and migrates it into a working-looking app. Both fail *silently*, which is precisely what a boot guard exists to prevent.

**Consequences:**
- Single writer. Fine at this scale (WAL; a second writer inside the process fails at once with `SQLITE_BUSY` and nothing retries it, see ADR-023), but it is the ceiling if concurrent trading grows well beyond a few dozen active players.
- No network replication or read replicas. The database is only as available as the one host.
- Backups are file-level and must never be a plain `cp` — WAL mode means a naive copy can capture a torn state. A correct snapshot uses `VACUUM INTO` and verifies with `PRAGMA quick_check` before compressing. The backup tooling itself is deployment configuration and lives outside this repo.
- The schema must continue to be maintained in both `schema.sqlite.ts` and `schema.pg.ts`; this ADR does not retire the Postgres path.

---

## ADR-014: Changesets for Local Semver Versioning, Build-Injected into the Bundle

**Date:** 2026-08-15
**Status:** Accepted

**Decision:** The app carries a single semver version, managed locally with `@changesets/cli`. `server`, `frontend`, and `shared` are a changesets `fixed` group, so they never drift. The version, the short git SHA, and the build timestamp are injected into each bundle at build time and served publicly by `GET /version`.

**Context:** The app is deployed to a real host with real users and releases are getting more frequent, but nothing identified a build. Every package sat at `0.0.1` and had never moved, the repo had zero tags, the Swagger info block hardcoded `'0.0.1'`, and the only way to answer "what's deployed?" was to log into the host and read `git log`.

**Alternatives considered:**
- **Version in CI on merge** — rejected by requirement. Versioning is a deliberate act performed locally; CI has no release role in this project, and deploying deliberately doesn't touch versions.
- **Independent per-package versions** (changesets' default) — rejected. There is one deployable unit here, not three libraries. Three diverging numbers would raise "which one is the app version?" at exactly the moment you need a quick answer.
- **Read `package.json` at runtime** — rejected. `tsup` emits a flat `dist/index.js` with no `package.json` beside it, and `Dockerfile.server`'s runner stage copies neither `package.json` nor `.git`. It would work under a bare process manager and silently fail under Docker.
- **Report only the semver string** — rejected, see below.

**Why the payload carries a SHA:** versioning and deploying are independent, which is a requirement, not an accident. That means several deploys can legitimately carry the same version number, so the version alone does not identify a build. The short SHA does, and `buildTime` distinguishes rebuilds of the same commit.

**Why `fixed` rather than `linked`:** `linked` lets versions drift when packages are bumped separately. `fixed` guarantees all three always read the same, so "the app version" is unambiguous whichever package you look at. `@markettrader/tools-seed-game-history` is a dev-only tool and is `ignore`d.

**Why not `changeset tag`:** in a multi-package repo it emits `@markettrader/server@1.2.0`-style tags. Deploy tooling takes a git ref and constrains it to characters git actually allows in a ref, which excludes `@` — those tags would be rejected. `privatePackages.tag` is therefore `false`, and `scripts/tag-release.mjs` (`pnpm release:tag`) cuts a plain `vX.Y.Z` tag, which is what a deploy-by-tag needs.

**Consequences:**
- The workspace root's `package.json` version is not managed by changesets — the workspace root is not a changesets package. It is vestigial; `packages/server/package.json` is the canonical app version.
- Three `CHANGELOG.md` files are generated, one per fixed package. Accepted as the cost of a lockstep version.
- The version reaches production only by being committed and pushed: deployment builds from a fresh fetch of `origin`. A version bump that isn't pushed simply doesn't ship.
- `src/build-info.ts` needs a `typeof` guard on the injected globals. Dev runs under `tsx watch`, which has no define step, so a bare reference would throw a `ReferenceError` — dev reports `0.0.0-dev`. `vitest.config.ts` duplicates the tsup `define` block so tests exercise the real values instead of that fallback.
- `/version` is public, matching `/health`. It exposes a version and a commit SHA to anyone; `/health` is already public, so this adds little, and being able to check a deploy with one curl is the point. (The Swagger UI at `/docs` was public too when this was written; it is now mounted only outside production.)

**See also:** the "Versioning and Releases" section of `CLAUDE.md` for the operator flow.

---

## ADR-015: OpenTelemetry for Traces, Metrics, and Logs; Sentry Retired

**Date:** 2026-08-15
**Status:** Accepted
**Supersedes:** the Sentry integration introduced alongside ADR-014

**Decision:** The app emits OpenTelemetry traces, metrics, and logs over OTLP to an OpenTelemetry Collector, from both the server and the browser. Instrumentation is **patch-free by design** — no module monkey-patching anywhere. Sentry is removed. All telemetry is disabled unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set.

**Context:** The app runs a multi-month tournament on a single host (ADR-013), and the only observability was pino to stdout plus Sentry 5xx capture. There were no metrics and no traces, so questions like "why was that trade slow?", "how often is Yahoo rate-limiting us?", and "how many WebSocket clients are actually connected?" could only be answered by logging into the host and reading logs.

**Why patch-free is the load-bearing decision.** The standard OTel Node setup patches modules as they load, which requires the SDK to start before any instrumented module is imported. Under ESM that needs an `import-in-the-middle` loader hook, and under a **bundler** it needs a separate entry point launched with `node --import ...` — because esbuild hoists every external `import` to the top of the output file, so no import ordering inside `src/` can win. That would have meant editing the `dev` script, `Dockerfile.server`'s `CMD`, **and** however the deployed process is launched — which is deployment configuration maintained outside this repo, and therefore the change most likely to be forgotten. Forgetting it yields a production process that silently emits nothing.

None of it is necessary here, because every signal has a real registration point:

| Concern | Mechanism | Patching |
|---|---|---|
| HTTP server spans, route names, context extraction | `@fastify/otel`, registered as an ordinary Fastify plugin | no |
| Outbound HTTP spans | `@opentelemetry/instrumentation-undici` via `diagnostics_channel` | no |
| Log ↔ trace correlation | a pino `mixin` reading the active span | no |
| Logs → OTLP | a pino `transport` target | no |
| Domain metrics and spans | explicit calls in our own code | no |

The undici piece holds for a structural reason: every outbound call in this codebase is global `fetch` (`providers/alpaca.ts`, `providers/market-status/alpaca.ts`, and `yahoo-finance2` v3 internally). `fetch` is a global, not a module import, so no patching scheme *could* reach it — `diagnostics_channel` is the only mechanism, and it behaves identically under `tsx`, under tsup's bundle, and in Docker.

The cost is nil: `instrumentation-http` would only have added a lower-level span beneath the Fastify one, and `@fastify/otel` supersedes `instrumentation-fastify` outright. Route templates come out *better*, because the plugin reads Fastify's own routing table instead of inferring it.

**If a future instrumentation genuinely requires patching**, it will need the `--import` bootstrap described above, including the change to how the deployed process is launched. Weigh that against writing a manual span first.

**Alternatives considered:**
- **`@opentelemetry/auto-instrumentations-node`** — rejected. ~40 transitive packages instrumenting libraries this project does not use, right after a Dependabot cleanup, and it drags in the patching bootstrap for no coverage this app needs.
- **Prometheus `/metrics` scrape endpoint on the server** — rejected. Push-to-collector is one pipeline for all three signals; a scrape endpoint would be a second, separate path with its own exposure and firewall story.
- **Keeping Sentry alongside OTel** — rejected as duplicate error reporting with two systems to run. See the consequence below.

**Two implementation traps worth recording:**

1. **Metric instruments must be created lazily.** `metrics.getMeter()` returns whatever provider is registered *at call time*, and unlike the trace API there is no proxy that back-fills a real provider later. Because `observability/telemetry.ts` is imported through `app.ts` before `initTelemetry()` runs, building instruments at module load binds every one of them to the no-op meter for the life of the process — and every metric silently reads zero. `telemetry.ts` therefore defers construction to first use; `tests/observability/telemetry.test.ts` encodes the import order that broke.
2. **The pino OTLP transport runs in a worker thread** and inherits nothing from the in-process SDK, so the resource attributes must be passed to it explicitly. Otherwise every log record arrives tagged `service_name="unknown_service"` and cannot be joined to its trace.

**Consequences:**
- **No error alerting until a metrics backend and alert rules exist.** Errors are not lost — they stay in the process logs with trace ids attached — but nothing pages anyone. This is the accepted cost of retiring Sentry and the strongest reason to stand up a collector promptly.
- Retiring Sentry fixed a latent bug in the code it replaced: the old `attachSentry` hook read `reply.statusCode` in `onError`, where Fastify has not applied the status yet and it is still 200. Its `>= 400 ? … : 500` fallback therefore classified *every* thrown error as a 5xx, 4xx validation failures included. `attachErrorCapture` reads `err.statusCode` first.
- `/otel` is a public, unauthenticated write path into the telemetry store — the SPA posts to it before anyone signs in. Whatever proxy exposes it must cap body size and rate; without those caps it is a trivial flood vector. Note the failure mode when the route is missing is silent: browser telemetry 404s and the SPA keeps working.
- `vite.config.ts` now sets `envDir` to the workspace root so the single root `.env` feeds both packages. Only `VITE_`-prefixed variables reach the bundle, so server secrets in that file are not exposed.

**See also:** `docs/observability.md` for the metric catalogue and what is instrumented.

---

## ADR-016: PostHog for Product Analytics, Error Tracking, Replay, and Log Export

**Date:** 2026-10-08
**Status:** Accepted
**Amends:** ADR-015 (browser exceptions move to PostHog; server logs gain a second destination)

**Decision:** Add PostHog alongside OpenTelemetry. PostHog takes the questions OTel cannot answer: who did what (product analytics), what a player saw when something broke (error tracking linked to session replay and the person), and a hosted log search. OTel keeps traces, metrics, and the collector pipeline. Like OTel, all of it is off unless configured — `POSTHOG_KEY`/`POSTHOG_HOST` on the server, `VITE_POSTHOG_KEY`/`VITE_POSTHOG_HOST` in the build — and a missing key never throws.

**Who owns which signal:**

| Signal | Owner | Why |
|---|---|---|
| Traces, metrics, Web Vitals | OTel | Already instrumented patch-free (ADR-015); PostHog adds nothing |
| Browser exceptions | PostHog | Linked to replay and person; OTel's error log capture stays only as the fallback when PostHog is off |
| Server 5xx | Both | The span status is what makes failed traces filterable; PostHog error tracking attributes the fault to a user |
| Server logs | Both, independently | Two pino transport targets with separate level floors (`OTEL_LOG_LEVEL_MIN`, `POSTHOG_LOG_LEVEL_MIN` default `warn` — PostHog bills logs by volume) |
| Product events | PostHog | — |

**Business events are captured server-side**, by one subscriber on the domain `EventBus` (`observability/analytics.ts`), keyed by `users.id` — the id the browser `identify`s. The server is the only place that sees all of them: a resting order filled by the settler or a game ended by the clock has no client request behind it. Client-side capture is kept for what only the browser knows — order placement, watchlist actions, login. `trade.executed` carries an `origin` so an admin force-execute is not counted as the player's activity.

**The browser reaches PostHog through a same-origin `/relay` proxy**, not PostHog's domain. That keeps the CSP at `'self'`, and ad blockers — which match PostHog's hostnames and paths like `/posthog` or `/analytics` — see first-party traffic. The path is deliberately bland. Like `/otel` it is an unauthenticated write path, rate-capped at the proxy, but sized for session replay: its batches are far larger and more frequent than OTLP payloads, and `/otel`'s caps would make replay fail with silent 413s and 429s.

**posthog-js loads after first render, in its own chunk** (~100 kB gzip), like the OTel browser SDK. `lib/posthog.ts` is a facade that buffers calls until it arrives, so call sites never import the SDK. `lib/posthogConfig.ts` holds the enabled flag apart from the facade so reading it never pulls the SDK into a chunk.

**Alternatives considered:**
- **Logs via the collector** (a PostHog exporter in the otelcol `logs` pipeline) — rejected as the *only* path: it ties PostHog logs to the collector being deployed and running. A direct transport target works in dev and with no collector at all.
- **posthog-node's own tracing** — rejected; traces stay on OTel (ADR-015).
- **PostHog Group analytics** (each game as a group) — deferred. It is a paid add-on; `game_id` is on every event as a property meanwhile.

**Consequences:**
- Dev and production share one PostHog project; every event carries `environment` so dev traffic can be filtered out.
- Source maps upload only from a build that has a personal API key (`POSTHOG_PERSONAL_API_KEY`, `POSTHOG_PROJECT_ID`); without it production stack traces stay minified. The plugin is imported on demand so a missing CLI binary cannot break `pnpm dev`.
- The reverse proxy needs the `/relay` locations; that is deployment configuration outside this repo. When the route is missing the SPA keeps working and analytics silently 404s.

**See also:** `docs/observability.md` → PostHog.

---

## ADR-017: CodeQL Code Scanning with Project Invariant Queries

**Date:** 2026-10-15
**Status:** Accepted

**Decision:** Run GitHub CodeQL (`security-extended`) on every push and PR to `main` and weekly, plus a custom query pack, `markettrader/invariants` (`.github/codeql/`), that turns the project's written rules into checks: credential and PII flows, Postgres decimal handling, route auth, WebSocket lifecycle, transactional money writes, and "X only in file Y" boundaries. Each query has fixture tests, and CI runs them before analysis. `docs/codeql.md` is the catalogue.

**Why CodeQL rather than ESLint for these:** most of the rules are about how values move ("this token never reaches a logger", "a decimal read reaches a response without `Number()`") or about ordering and enclosure ("listeners before the first await", "audit row in the mutation's transaction"). Those need interprocedural data flow and control flow that lint rules don't have. The pure import/location restrictions could have been ESLint rules, but they live in CodeQL too. That way a known violation surfaces as an alert instead of failing `pnpm lint`, and all invariants are in one place.

**Severity policy:** `error` with a `@security-severity` is only for credential leaks, auth bypasses and DOM-injection sinks, all of which hold today, so a new one fails the check. Every business-rule or structural invariant is a `warning`, including the ones with known violations, so they annotate PRs without blocking them.

**Alternatives considered:**
- **Semgrep** — its patterns are easier to write, but they are mostly syntactic. They can't follow a value from a Drizzle result through destructuring and spreads into a reply, and it would add a second scanning service next to GitHub's built-in one.
- **Tests only** — tests cover behaviour on the paths they exercise. These are properties that must hold on every path, including code that hasn't been written yet.

**Consequences:**
- The query pack pins `codeql/javascript-all` through its lock file. The workflow uses `tools: latest` so the CLI is never older than that library.
- Queries scope files by path suffix (`packages/server/src/...`), so test fixtures must mirror the repo layout. Code-scanning `paths` exclude `tests/`, `tools/` and `e2e/`.
- Known violations are left open as alerts. They are tracked in `docs/codeql.md`, not suppressed.

---

## ADR-018: Per-User Limits on `@fastify/rate-limit`, Quotas Counted From Source Rows

**Date:** 2026-10-14
**Status:** Accepted
**Amends:** ADR-002 (rate limiting stays a Fastify plugin; it gains a per-user key and a resolver)

**Decision:** Every per-user abuse control resolves its ceiling through one `LimitResolver` (`packages/server/src/limits/`), in this order:
1. `LIMITS_ENABLED=false` → unlimited
2. admin → unlimited
3. per-user override → exactly that value, and the chain stops here (no probation, no multiplier)
4. otherwise the global live option, cut to `LIMITS_PROBATION_PERCENT` (rounded up, at least 1) for accounts younger than `LIMITS_MATURITY_DAYS` — on every per-user limit except the socket cap, where one game page already holds two sockets
5. ×`LIMITS_PRIVILEGED_MULTIPLIER` when `request.ip` is in `LIMITS_PRIVILEGED_CIDRS`

`LIMITS_ENABLED=false` lifts every per-user limit and the per-IP registration quota. It does **not** lift the pre-existing per-IP route limits (login, register, refresh, `/stocks/*`, WS upgrades): those are a separate layer with fixed numbers, wrapped by `withPrivilegedIp` so they gain only the privileged multiplier. Global values are live options in the `limits` config category. Overrides are rows in `user_limit_overrides`, audited like every admin write.

**Three kinds of limit share the resolver but not the counter:**

| Kind | Counted by | Why |
|---|---|---|
| Request rate (trades/min, cancels/min, invite-code lookups/min) | `@fastify/rate-limit`, keyed `u:<userId>`, with an async `max` that calls the resolver (`rateLimitFor`) | The plugin already does windows, headers, and eviction; per-request `max` makes overrides apply on the next request |
| Quota over a window (games created/week, joins/day, registrations per IP/day) | `COUNT(*)` over the real rows (`games.created_by`, `game_players.joined_at`, `users.registration_ip`) | Durable across restarts, and cannot drift from the truth: a deleted game stops counting |
| Concurrent cap (active games, open orders, watchlists, sockets) | `COUNT(*)` of current rows, or the live socket registries | Same |

Two rates are not on the plugin:
- The global per-user request ceiling (`LIMIT_API_REQUESTS_PER_MINUTE`). A route carries only one `config.rateLimit`, so the ceiling is enforced by the in-memory `UsageTracker` from a global `preHandler`.
- Live `subscribe` frames (`LIMIT_WS_SUBSCRIBES_PER_MINUTE`). A frame is not an HTTP request, so the `/games/:id/live` route keeps its own per-user `SlidingWindowCounter`, shared across that user's sockets.

**Write ceilings are not unconditional.** Admins and the off switch get no open-order or watchlist write ceiling: limits apply to players, not operators. Every resting order's and watched symbol's fan-out into the price poller is still bounded by `PRICE_POLLER_MAX_SYMBOLS`, which stays the backstop.

**Monitoring is aggregated in memory and rolled up hourly.**
- `UsageTracker` counts requests per subject (user, or IP when logged out) × registered route × hour, and denials per subject × limit × hour.
- The `usage-rollup` worker adds the counts into `api_usage_hourly` and `limit_denials_hourly` every `USAGE_FLUSH_INTERVAL_MS`, and prunes rows past `USAGE_RETENTION_DAYS`.
- OTel gets only `markettrader.limits.denied{limit}`. A user id on a metric attribute is unbounded cardinality (ADR-015).

**Alternatives considered:**
- **A custom limiter for everything** — rejected. It reimplements a working plugin, plus its store and eviction, to gain uniformity.
- **A usage-counter table driving every limit** — rejected. That is a database write per request (a poor fit for SQLite under load), and the counters drift from the rows they claim to count.
- **Per-user OTel metrics** — rejected on cardinality.
- **Separate probation values per limit** — rejected for one percentage knob. Per-user overrides already cover the exceptions.

**Consequences:**
- **Single-host assumption.** Rate windows, the subscribe window, the override cache, and unflushed usage are per process. A restart resets rate windows (quotas are unaffected). A crash loses at most one flush interval of usage. Moving to several instances means a shared store, as already noted for the login throttle.
- **Quota overshoot.** A count-then-insert check is not atomic on either database: the count is a plain read, so SQLite's single writer does not help, and every request in flight between the count and the write can read the same total and be admitted. The overshoot is bounded by that number of in-flight requests, not by one. Registration, the sybil control, awaits argon2 in that gap, so it is serialised per IP from count to insert by an in-process `KeyedLock` (`limits/keyed-lock.ts`); that relies on the single-process deployment above. The other quota and concurrent checks stay soft, bounded by one user's own concurrent requests.
- **`request.ip` is load-bearing.** The privileged allowlist and every per-IP limit depend on `TRUST_PROXY` matching the proxy hop. `/admin/config` and `/admin/limits` show the caller's IP as the server sees it, so this can be checked.
- **New close code.** `4429` (`WS_LIMIT_EXCEEDED_CLOSE_CODE`) refuses a socket past the per-user connection cap. It is disjoint from 1008 and 4400, and clients treat it as a plain backoff.
- **Registration IPs are stored.** `users.registration_ip` is personal data; `docs/pii-inventory.md` lists it with everything else the system keeps about people.

**See also:** `docs/design.md` → User limits; `docs/pii-inventory.md`.

---

## ADR-019: Server-Side LLM Stock Analysis Through OpenRouter

**Date:** 2026-10-17
**Status:** Accepted
**Amends:** ADR-018 (one quota is counted outside the insert's transaction)

**Decision:** An **Analyze** button on the quote view asks an LLM for a position-independent BUY / HOLD / SELL verdict on a stock. The call goes from the server to OpenRouter (default model `openrouter/free`, live option `ANALYSIS_MODEL`) and never from the browser. The prompt carries no player data, so one result serves every user. It is cached per symbol for `ANALYSIS_CACHE_TTL_MS` (default one day). Each user may generate `LIMIT_STOCK_ANALYSES_PER_DAY` fresh analyses (default 10); viewing a cached one is free. The feature is off unless `OPENROUTER_API_KEY` is set, and always off under `NODE_ENV=test`: `createLlmClient` returns null, like PostHog, so a developer's key can never make the suite spend budget.

**OpenRouter is a new external data processor.** It receives only public market data: the quote, day stats, a computed summary of a year of daily bars, Yahoo fundamentals, and the company profile. The request has no user id, username, IP, or `user` field. OpenRouter sees the server's IP and nothing about the player. `OPENROUTER_API_KEY` joins the `SecretEnvLeak` query's secret list. `LlmError` messages carry only a status and an error code, never the upstream body, headers, or key.

**One append-only table, `stock_analyses`, is both the shared cache and the quota ledger.** It holds one row per attempt that reached the model, `ok` or `failed`. Following ADR-018, quotas count source rows and there is no counter table:

| Question | Rows counted |
|---|---|
| Cache hit | Newest `ok` row for (`symbol`, `prompt_version`, configured `model`) inside the TTL |
| User quota (`stockAnalyses`) | `ok` rows with `generated_by` = the user in the last 24 h. Failures never cost the user |
| Global ceiling | **All** rows in the last 24 h, plus generations in flight. Each one spent an upstream request |

The key uses the **configured** model, not the one that answered. A live probe of `openrouter/free` on 2026-10-17 reported a different backing model in the response's `model` field on each call, so a key on the reported model would never hit. `reported_model` is stored for display and spans only. Bumping `PROMPT_VERSION` (`services/stock-analysis/prompt.ts`) invalidates the cache with no migration. The `stock-analysis-prune` worker deletes rows hourly, past `max(ANALYSIS_RETENTION_DAYS, TTL, 24 h)`, so it can never delete a live cache entry or refund a quota.

**The global ceiling sits outside the limits resolver on purpose.** `ANALYSIS_MAX_GENERATIONS_PER_DAY` (default 50) is a spend backstop, not a per-user limit. It binds admins, overridden users, and `LIMITS_ENABLED=false`, and the privileged-IP multiplier does not raise it. It plays the role `PRICE_POLLER_MAX_SYMBOLS` plays for the poller. 50 is OpenRouter's daily cap on free models for an account with less than $10 of credits; with $10 or more the cap is 1000. A refusal is 503 `ANALYSIS_CAPACITY` with `Retry-After` set to when the oldest row ages out.

**A slow generation answers 202 and the client polls.** The same smoke test sent the real prompt (about 1450 prompt tokens) through `openrouter/free`. Latency ranged from 13 s to 52 s per call. In one call the router picked a reasoning model that spent 954 tokens thinking despite `effort: 'low'`, and the answer was still good. The first real request timed out at 40 s. The `/api/` location uses nginx's default 60 s `proxy_read_timeout`, so a synchronous request cannot reliably finish in time. The fix belongs in the app, not in the deployment:
- `POST /stocks/:symbol/analysis` runs every pre-check, then starts or joins the generation and waits at most `ANALYSIS_RESPONSE_WAIT_MS` (default 25 s, admin-panel max 50 s). If the generation settles in that time, the answer is 200 or the mapped error, as before. If not, the answer is **202** `{ status: 'generating', usage }`, and the generation keeps running in the background.
- `GET …/analysis/status` reports `generating` and `lastFailure`. `lastFailure` is a process-local, bounded record of the key's most recent failure, kept for about 5 minutes. While generating, the client polls status every ~2.5 s. When `cached` turns true it POSTs again, which is a free cache hit. When a failure appears, it shows the error inline.
- `ANALYSIS_TIMEOUT_MS`, the deadline on the LLM call itself, is no longer tied to the proxy. Its default is 90 s and the admin-panel max is 180 s.

**Per-user concurrency is fail-fast, and the quota is counted with no transaction.** This deviates from the CLAUDE.md rule "count inside the insert's transaction":
- An in-process `busyUsers` set marks a user from the quota count until their generation settles, not merely until their HTTP request returns. A second fresh generation from that user in the meantime gets **409 `ANALYSIS_IN_PROGRESS`**. If the mark ended with the request, a user could start one background generation per 202 and overshoot their quota.
- Count, LLM call, and insert run while the user is marked busy, not inside a database transaction. An LLM call can take up to `ANALYSIS_TIMEOUT_MS`. Held inside a transaction, it would keep SQLite's single writer (and a Postgres connection) for that long and stall every trade.
- In one process, the per-user quota is exact, because the busy mark spans count to insert. Single-flight per key is exact too: the in-flight map is checked and set with no `await` between them. The global ceiling does not overshoot either. Its check adds every *other* busy user — each one is a leader still in its checks or with a generation running — so simultaneous leaders cannot all pass at cap − 1. That errs strict: near the cap, a request can be refused for a peer whose request turns out to be a free cache hit. All of this holds on the single-host deployment (ADR-013, ADR-018).

The order of checks matters. Cache, then joining an in-flight generation for the same key (`source: 'shared'`, free), and only then the breaker, the busy check, and the quotas. A user at their limit, or during an outage, still sees cached results. A same-user request for a symbol that is already in flight joins it instead of getting a 409.

**The LLM client is generic and lives under `providers/llm/`.** `LlmClient.complete({ model, systemPrompt, userPrompt, jsonSchema, maxOutputTokens, timeoutMs, signal })` knows nothing about stocks. `OpenRouterClient` is its only implementation, and it maps every failure to one `LlmError { code, scope, retryAfterMs, reachedModel }`, including the errors OpenRouter reports inside an HTTP 200. A later LLM feature reuses the client unchanged. Model output is untrusted: a tolerant JSON extraction, then Zod. The JSON Schema sent upstream is only a hint.

**Transport is the official `@openrouter/sdk`, confined to `providers/llm/`** (CodeQL `llm-sdk-confinement`, which also covers `openai` and `@anthropic-ai/sdk`). It replaced a hand-written `fetch` client, for typed requests and errors and for app attribution. Its defaults are wrong for this use in four places, and the client overrides each one:
- **Retries off** (`retryConfig: { strategy: 'none' }`). The default backs off on every 5xx for up to an hour, and each retry spends free-tier budget the cooldown and the breaker already ration.
- **Attribution needs a referer.** OpenRouter keys an app on `HTTP-Referer`; a title alone (`X-OpenRouter-Title`, or the legacy `X-Title` the first client sent) showed as "Unknown" in the dashboard. The client sends `appTitle: 'MarketTrader'` and `httpReferer: CORS_ORIGIN`, the frontend's public URL, which production already refuses to leave at the dev default.
- **The SDK reads `process.env` itself.** `server: 'production'` is pinned so `OPENROUTER_BASE_URL` cannot redirect the key, and a silent `debugLogger` stops `OPENROUTER_DEBUG` from turning on its console logger, which prints secrets.
- **Validation is strict.** The SDK rejects a 200 that misses a field or carries only an `error` object, which OpenRouter does. The client re-reads such a body raw, so classification is unchanged. A per-call `signal` overrides the SDK's `timeoutMs`, so the deadline and the shutdown signal are combined into one signal.

Its postinstall script, which calls openrouter.ai to check model-name types, is disabled in `pnpm-workspace.yaml`.

**Request shaping comes from the same live probe.**
- Each request sends `reasoning: { effort: 'low' }` and `max_tokens: 4000`. With 1500 tokens and default effort, `openrouter/free` routed to a reasoning model that spent the whole budget thinking and returned `content: null` with `finish_reason: "length"`. At low effort it answered clean JSON in about 13 s.
- Reasoning is not excluded. Another free model (`poolside/laguna-xs-2.1:free`) returned empty `content` with `finish_reason: "stop"`, so when `content` holds no JSON the client takes the last JSON object in `reasoning`.
- No `provider.require_parameters`: with the free router it can filter out every candidate model.
- One request and no retries, because every retry spends another unit of the free daily budget.

**A process-wide breaker pauses the feature for account-level failures** (`services/stock-analysis/breaker.ts`). Without it, every user would find the same outage by spending a request on it. Cached results keep working while it is open, and the status endpoint reports `available: false` with a `retryAt`. An upstream delay (`Retry-After`, or a spend limit's `resets_at`) wins over the default, and no pause lasts more than 24 h:

| `LlmError` code | Upstream | Default pause |
|---|---|---|
| `AUTH` | 401, or a 403 that is neither a budget nor a moderation block (a 401 body read `{"error":{"message":"User not found.","code":401}}`) | 1 h |
| `NO_CREDITS` | 402 | 15 min |
| `SPEND_LIMIT` | 403 with budget metadata | until `resets_at`, else 1 h |
| `RATE_LIMITED` | 429, or a 402 from the in-flight budget | `Retry-After`, else 60 s |
| `BAD_REQUEST` | 400, 404 | 15 min, **for the configured model only**: changing `ANALYSIS_MODEL` lifts it |

Account-wide and model-scoped pauses are tracked separately, so neither shortens or lifts the other. A 429 whose `limit_source` is `upstream_provider_shared_pool` names one free model's saturated pool, not the account. That 429 is a request-scoped `UPSTREAM_ERROR` and never trips the breaker: the router picks another model next time.

Request-scoped failures (`TIMEOUT`, `TRUNCATED`, `INVALID_OUTPUT`, `REFUSED`, `UPSTREAM_ERROR`) write a `failed` row when the model was reached. They put that key on a 60 s cooldown (`FAILURE_COOLDOWN_MS`) for every user, and they charge nobody. Trips are counted by `markettrader.analysis.breaker.trips{reason}`.

**Alternatives considered:**
- **Two tables (a cache and a usage ledger)** — rejected. They record the same event twice and can drift. One row per attempt answers all three counting questions.
- **Reserving a `pending` row before the call** — rejected. It would make the quota atomic across processes, but a crash mid-call leaves a row that charges the user and blocks the key until something sweeps it. On one process the busy set gives the same exactness with nothing to clean up.
- **Queueing a user's second request on `KeyedLock`** — rejected. A queued request would wait for the first generation, then run its own, far past nginx's 60 s read timeout. The client would see a 504 while the server still spent the call.
- **Raising `proxy_read_timeout` on `/api/`** — rejected. It is deployment configuration outside this repo, it applies to every API route, and it is fragile: any other proxy in the path brings its own idle timeout, and a slower model breaks it again.
- **Staying synchronous with a short LLM timeout** — rejected. Slow free models would fail, not just answer late, and each failure still spends a unit of the daily budget.
- **Pinning a fast, specific model** — not a design fix. An operator can do it through `ANALYSIS_MODEL`, but the design must hold up on the free router's latency.
- **Pushing the result over SSE or the WebSocket** — rejected. It needs more machinery than polling a cheap status endpoint every few seconds, and both WebSocket routes carry game and price events, not per-user results.
- **Calling OpenRouter from the browser** — rejected. It exposes the key, or forces a per-user OAuth flow, and puts the cache, the quota, and the ceiling outside the server's control. It would also add an origin to the CSP.
- **Web-search grounding** (`:online` models, plugins) — rejected for now. It costs more per call, and its results are nondeterministic, so a shared day-long cache would freeze one arbitrary search.

**Consequences:**
- **Process-local state.** The busy set, the in-flight map, `lastFailure`, the breaker, and the ceiling's in-flight term live in one process. A restart closes the breaker and drops in-flight calls. Their rows are never written, so they cost the user nothing.
- **No stale fallback.** While the breaker is open, an analysis whose TTL has passed is not served as stale. The user sees "temporarily unavailable" until it closes.
- **Behavioural data is stored.** `stock_analyses.generated_by` together with `symbol` records which stocks a user asked about. Retention is `ANALYSIS_RETENTION_DAYS` (default 30), and account deletion sets `generated_by` to NULL so the row stays as shared cache. `docs/pii-inventory.md` lists it.
- **Deployment.** The host needs `OPENROUTER_API_KEY` in its service environment and outbound HTTPS to `openrouter.ai`. No proxy route, timeout, CSP, or `/relay` change is needed, as long as `ANALYSIS_RESPONSE_WAIT_MS` stays under the proxy's `proxy_read_timeout`.

**Revisit when:** the deployment runs more than one server process (the busy set, single-flight, `lastFailure`, the breaker, and the ceiling then need a shared store or `pending`-row reservations), or the default moves to a paid model (the ceiling becomes a cost control and should probably be priced in tokens, not calls).

**See also:** `docs/design.md` → Stock analysis; `docs/superpowers/specs/2026-10-17-stock-analysis-design.md`.

---

## ADR-020: Shares in an Open Sell Order Stay in the Holding (`reserved_quantity`)

**Date:** 2026-12-03
**Status:** Accepted

**Decision:** `portfolios.quantity` means shares **owned**. A new column, `reserved_quantity`, counts how many of them open sell orders hold; available to sell is the difference. A sell that rests (a working limit/stop sell, a market-closed sell, a short bracket's sell entry) raises `reserved_quantity` at placement, lowers it again on cancel or expiry, and takes the shares out of both counts when it fills. The row is deleted only when `quantity` reaches 0. Every write to the table is in `services/holdings.ts`.

**Reason:** Until v1.5.0 a resting sell physically removed its shares from `portfolios` at placement and deleted the row at zero. One choice produced a family of defects:

- The position vanished from the holdings list, the position card, the chart's cost line, the trade dialog and live prices while the order was open.
- Cost basis and open date were destroyed. Cancelling handed the shares back at the order's trigger price; a fill recorded zero realized P&L, no close stats and no `position.closed`, so a stop-loss never counted as a loss.
- Valuation had to add the missing shares back, at a price it had to find somewhere. That add-back is where bracket legs were counted twice (fixed in v1.4.1) — a bug the model invites and the next person would write again.
- Two admin cancel routes never returned a sell's shares; three admin edit routes rewrote holdings with no idea some shares were promised to orders.

Keeping the shares in the holding removes the add-back, keeps cost basis and open date where every fill can read them, and makes "what do I own" one row.

**How it is held together:**
- **A database CHECK**, `0 ≤ reserved_quantity ≤ quantity`, on both dialects. SQLite adds it by table rebuild (generated migration).
- **Guarded relative writes.** Each helper is one `UPDATE … WHERE <guard on the row's own columns> RETURNING`, inside the caller's transaction, so it is correct under Postgres READ COMMITTED as well as SQLite's single writer. Sell helpers return cost basis, open date and the position's recorded trough from that statement.
- **The existing write order is kept** (cash, then holding, then the trade row's status flip) in both fill and cancel, so the two paths still take their row locks in the same order. A reservation guard that fails re-reads the order: no longer open means an ordinary lost race; still open means the data is wrong.
- **Wrong data is reported, not repaired.** `HoldingInvariantError` is thrown, the worker isolates it per order and logs at error level, and the order stays open. No clamp, no "recreate the row" fallback (that fallback minted shares).
- **One fill path.** `fillOpenOrder` derives what an order reserved from its own row; trigger fills, market-closed settles and admin force-executes all use it. The separate settle implementation, which only moved cash, is gone.
- **CodeQL.** `portfolios-write-outside-holdings` confines writes to the module; `valuation-adds-back-open-sells` flags any valuation that adds quantity × price for open orders; `absolute-balance-write` covers `reservedQuantity`.

**Existing data is converted once, in application code.** `backfillReservedQuantity` runs after migrations and before the app is built (workers start inside `buildApp`). For each position with open reserving sells it replays the player's executed trades under the new meaning, requires the result to equal the stored row plus the open orders' shares, then writes the rebuilt row. It is one transaction and records a marker (`system_settings`, `data_migration.reserved_quantity`). A position that does not reconcile aborts the whole conversion and the process — there is no approximate path. `node dist/index.js --migrate-only` runs migrations and the conversion, prints the report and a reservation check, and exits non-zero on drift.

**Alternatives considered:**
- **Snapshot cost basis and open date onto the order row** — rejected. It repairs realized P&L only. The position still disappears, valuation still needs an add-back, and a partial fill or an add-on buy while the order rests makes the snapshot stale.
- **A separate `reservations` table** — rejected. The trades rows already are the reservations; a second table is a second copy to keep in step. A counter on the holding, checked against the orders, is the smaller invariant.
- **Compute reserved shares on read (sum the open sells every time)** — rejected. Every availability check would need the sum inside its transaction and a lock on the holding to be race-free; the counter gives the guard a column to test in the same `UPDATE`.
- **A SQL data migration** — rejected. Rebuilding average cost needs an ordered replay of trades with a reconciliation check, which is not expressible in a migration that must also run unchanged on two dialects, and migration files here are generated, never hand-written.
- **Convert lazily, per position, on first touch** — rejected. Both models would be live at once and every read path would need to know which one a row is in.

**Consequences:**
- **This release is not rollback-compatible.** Older code reads `quantity` as "shares not in orders" and would count reserved shares as sellable and add open sells back on top. Rolling back needs the documented undo SQL (or the pre-conversion backup) with the app stopped. `docs/deployment.md` → *Releases that convert data*.
- **Behaviour players will see.** Positions under a stop stay listed at their real cost; cancelling no longer rewrites cost basis; stop, pending and bracket-leg sells count toward realized P&L, streaks and the `position.closed` achievements from now on (earlier fills keep their zeros); `cash-is-king` no longer fires while the last shares sit in an order.
- **Admins** cannot remove shares that open orders hold until those orders are cancelled.
- **Postgres is exercised only by reasoning.** The suite runs on SQLite; the CHECK migration and the guarded writes are written for both dialects but CI does not run them on Postgres.

**Revisit when:** partial fills are introduced (a fill then takes part of an order's reservation, and the invariant needs a "remaining quantity" on the order), or short selling is allowed (reserved shares of a position the player does not own).

**See also:** `docs/design.md` → Holdings and open sell orders; `docs/deployment.md` → Releases that convert data.

---

## ADR-021: Mock Backends and `/__e2e` Control Routes for the End-to-End Suite

**Date:** 2026-12-14
**Status:** Accepted

**Decision:** Each of the three things the server gets from outside has a `mock` value on its selector: `STOCK_PROVIDER=mock` (already existed), `MARKET_STATUS_PROVIDER=mock` and `LLM_PROVIDER=mock`. An app built on any of them registers `routes/mock-control.ts`, a small admin-only group under `/__e2e` that sets a price, sets the trading session, queues LLM outcomes, and resets all three. `validateProductionEnv` refuses every `mock` value, so a production process has neither the mocks nor the routes.

**Reason:** The Playwright suite runs the real server, but it could only reach one state of the world: prices fixed for the whole run, the session decided by the wall clock, and stock analysis off. That left whole families of behaviour untestable in a browser — a limit order filling when the price crosses it, an order placed while closed settling at the open, a price or leaderboard changing over the WebSocket, the Analyze button and its result. Everything else a spec needs to vary (market-hours mode, limits) is already a live option an admin can set through `/admin/config`.

**How it is held together:**
- **The routes follow the instances, not a flag.** `findMockBackends` looks at the providers the app was actually built on; a control exists only for a backend that is a mock. There is no "test mode" switch that could be on while real backends are in use.
- **Production cannot have one.** The refusal is on the provider values themselves, and it names every offending variable in one boot error.
- **Admin-only anyway.** The routes take `requireAdmin`, so on a developer machine running `STOCK_PROVIDER=mock` they are not open to an anonymous caller. They are hidden from the OpenAPI document.
- **One scripted LLM.** The server suite's `FakeLlmClient` and the e2e client are the same class (`providers/llm/scripted.ts`), so the two cannot drift.
- **Caches are not bypassed.** The mocks sit under the same `CachedProvider` and `CachedMarketStatus` as real backends; the e2e server runs with near-zero `STOCK_CACHE_TTL_MS` and `MARKET_STATUS_CACHE_TTL_MS` so a change is visible at once.

**Alternatives considered:**
- **Env-only switches and one server per mode** — rejected. Prices still could not move mid-test, and each mode costs a second server boot per run.
- **Stubbing the network in the browser (`page.route`)** — rejected for these cases. It tests the UI against invented responses, so the trigger worker, the settler, the poller and the WebSocket fan-out — the parts most likely to break — would not run.
- **Writing prices and orders into the SQLite file from the test** — rejected. It bypasses the provider and the workers in the same way, and couples specs to the schema.
- **A general "test mode" flag** — rejected. One flag that changes several behaviours is exactly what must never be on in production; per-backend mocks are refused individually and cannot be half-on.

**Consequences:**
- `LLM_PROVIDER=mock` turns stock analysis **on** without a key. The e2e server therefore always has the feature on; the off state is covered by the server and component suites.
- `MockMarketStatus` starts in `REGULAR`, so the e2e run no longer depends on the time of day it is started.
- The Discover worker is the one consumer that reads the NYSE calendar directly (it files market movers under a session date). While the mock market session is running, its capture gate asks the mock instead of the calendar; the session date still comes from the calendar. Without this the Discover spec failed whenever the suite ran during regular trading hours, which the first CI run did.
- A new external dependency needs a mock and a control here before its behaviour can be covered end to end.

**Revisit when:** specs need to run in parallel (the mocks are process-global, so the suite is serial), or a backend needs richer scripting than "the next value is X".

**See also:** `docs/design.md` → End-to-end tests.

---

## ADR-022: One Writer for Cash, and One Module for What an Open Order Holds

**Date:** 2026-12-11
**Status:** Accepted

**Decision:** `game_players.cash_balance` is updated only in `services/cash.ts`, the counterpart of `services/holdings.ts` (ADR-020). `debitCash` and `creditCash` are relative writes inside the caller's transaction; the debit is guarded on the balance covering it. The two absolute writes have their own names and purposes: `resetGameCash` for a game reset (which deletes the players' trades and holdings in the same transaction) and `setCashBalance` for the admin's chosen balance. A new seat's starting balance is part of the `INSERT` that creates it. What an open order holds — cash for a buy, shares for a sell — moves through four operations in `services/order-reservation.ts`: `reserveForOrder` at placement, `releaseOrderHold` on cancel or expiry, `settleFill` on a fill, and `reverseFill` for an admin reversal. Each reads what the order holds from its stored row.

**Reason:** Shares had one writer; cash did not. Placement, cancel, settle, fill and the admin routes each did their own balance arithmetic, and each order path paired its cash and share writes by hand. Two defects came out of that, both in the admin price edit:
- It read the balance outside its transaction and wrote it back as an absolute value, so a cash change that committed in between was lost (a 500 credit vanished: 9,100 where 9,600 was right).
- Its write was unguarded, so it could move cash for a trade a reversal had just cancelled. The reversal had the mirror image: guarded on the status only, it could refund a price an edit had just replaced. Both writes are now guarded on the status *and* the price their amount was computed from, and a lost race answers 409 `race_lost`.

A third came from the order paths computing a reservation in JavaScript and storing it separately: on Postgres `reserved_cash` is rounded to the cent, so a debit of the unrounded figure and a refund of the stored one could differ by a cent. Reserving from the inserted row removes that.

**How it is held together:**
- **Lock order.** Placement, cancel, expiry, fills and the admin trade edits take the player's cash row, then the holding, then an existing `trades` row (the order's status flip, a reversal, a price edit). A new order's insert comes first, but no other transaction can see that row until commit; the foreign-key lock it takes on the player row does not conflict with a balance update (reasoned, not tested on Postgres). The fill path writes `game_player_stats` after the cash row, so the cash row serializes it per player. `GameLifecycle.reset` was the exception at first (it deleted trades and holdings before resetting the cash, and could deadlock with a concurrent fill on Postgres); it now resets the cash first, then deletes the holdings and the trades, in the same order.
- **CodeQL.** `cash-write-outside-cash-module` confines updates of `cashBalance` to the module; `absolute-balance-write` allowlists only `setCashBalance` and `resetGameCash` there.
- **A test-only replay.** `expectCashInvariant` (`tests/helpers/invariants.ts`) rebuilds each player's balance from the starting cash, executed trades and open buys after the order and admin tests. It is not a production check: an admin cash edit writes a balance no trade explains.

**Alternatives considered:**
- **Keep the balance writes where they were and add the CodeQL guard only** — rejected. The rule would hold, but every order path would still pair cash and shares by hand.
- **A `CHECK (cash_balance >= 0)`** — deferred. It needs a schema change whose SQLite migration rebuilds `game_players`. The guarded debit already refuses an overdraft in the same statement.

**Consequences:**
- An admin price edit or reversal that loses a race is refused with 409 `race_lost` instead of applying on stale numbers.
- An admin buy price edit also re-derives the holding's average cost, by replaying the position's trades (`repriceBuyInHolding`). When the holding is not what its trades replay to (shares an admin granted or removed, or a cost an older model wrote), the edit is refused with 409 `holding_history_mismatch`.
- Statistics, achievements, and the average cost after a reversal are still not re-derived (`docs/design.md` → Known Gaps).

**See also:** ADR-020; `docs/design.md` → Cash and what an open order holds.

---

## ADR-023: SQLite Transactions Run on a Connection of Their Own; `@libsql/client` Stays on 0.14

**Date:** 2026-12-19
**Status:** Accepted
**Amends:** ADR-005 (its concurrency note) and ADR-013 (its single-writer consequence)

**Decision:** The SQLite client is `createSqliteClient` (`packages/server/src/db/sqlite-client.ts`), a wrapper over `@libsql/client` 0.14 that `db/index.ts` and the test fixtures both use. `@libsql/client` is not upgraded.

- **Connections.** Each transaction runs on a connection of its own, opened for it and closed when it commits or rolls back. Everything else runs on the client's own connection. `close()` closes that one and the connection of every transaction still open, rolling those back.
- **`PRAGMA foreign_keys = ON`** is set on every connection, the client's own and each transaction's.
- **`PRAGMA busy_timeout`.** `SQLITE_BUSY_TIMEOUT_MS` is how long a write waits for a lock that *another process* holds on the file. A lock held by a transaction of the same client is never waited for: the second writer fails at once with `SQLITE_BUSY`, as it did before, and nothing retries it. In terms of connections: a transaction's connection has the timeout only for its `BEGIN IMMEDIATE`, and only when no other transaction of the client is open; the client's own connection has it only while no transaction of the client is open.
- **After `SQLITE_BUSY`** on its own connection, the client replaces that connection.

**Context:** `@libsql/client` 0.14 runs a transaction on the client's connection, detaches that connection from the client, and never closes it: neither `commit()` nor `client.close()` reaches it, so every transaction left a connection open until garbage collection. On Windows the native library (`libsql` 0.4.7) crashes the process at random, with an access violation, when the collector finalizes connections that were never closed (a standalone repro: never with 60 such connections, 5 runs in 8 with 300, every run with 1,500, never when they are closed). The test fixtures were given a client that closes them first; this ADR is the decision for the server's own client.

Two things the old setup claimed did not hold:
- `db/index.ts` set `busy_timeout` once at startup. It was in force until the first transaction took that connection away: measured, the first transaction ran with 5000 and every connection after it with 0.
- Its comment said writer-vs-writer races were "handled by app-level `SQLITE_BUSY` retries". There are none.

**Why a write never waits for a lock of its own process:** libsql's local client is synchronous: a statement runs inside the call to `execute`. A statement that waits for a lock therefore blocks the event loop, and the transaction that holds the lock needs the event loop to commit. The wait cannot succeed: measured with two connections in one process and a 500 ms timeout, the second `BEGIN IMMEDIATE` froze the process for 639 ms and then failed with `SQLITE_BUSY`. A lock held by another process is different: that process keeps running, so the wait ends when it commits.

**Why the own connection is replaced after `SQLITE_BUSY`:** a statement that fails with `SQLITE_BUSY` stays active on its connection until it is garbage collected, because libsql does not reset it, and SQLite cannot end a transaction on a connection that still has an active write statement. Reproduced on 0.14.0 (and on 0.18.0, below) with one client: a write outside an open transaction fails with `SQLITE_BUSY`; the transaction commits; the next write through the client is reported as done. That write is not visible to any other connection, it keeps the write lock (every other writer gets `SQLITE_BUSY`), and when the collector runs it is dropped. A read in the same position pins the connection to one snapshot instead. This was in production code before this ADR. Statements that fail for another reason (a constraint, a syntax error) do not have this effect, and neither does `SQLITE_LOCKED` on a shared-cache in-memory database.

**Alternatives considered:**
- **Upgrade to `@libsql/client` 0.18.0**, which keeps a pool of connections and closes them in `close()`. Tried on this codebase:
  - *The in-memory rule did not decide it.* An in-memory database gets a single connection in 0.18, and using the client while a transaction holds it rejects with `TRANSACTION_ACTIVE` (reproduced). The suite runs on `file::memory:?cache=shared`, yet with the fixtures on the plain 0.18 client 1,742 of 1,747 tests pass (4 are skipped; the one failure is the test that counts a connection per transaction). No test uses the client while a transaction is open. The rule would still make tests and production differ: contention would be `TRANSACTION_ACTIVE` on one connection in tests, and `SQLITE_BUSY` across a pool of 20 in production.
  - *There is no per-connection setup.* A `PRAGMA` sent through the client reaches one pooled connection. Only the `timeout` option reaches all of them, and it applies to in-process locks too: with `timeout: 400`, a second transaction blocked the process for 508 ms and then failed.
  - *The pool hands out a connection after `SQLITE_BUSY`.* The lost write described above reproduces on 0.18.0 (`libsql` 0.5.29): the connection goes back into the pool, and a later statement that draws it is reported as done and then dropped. The pool has no way to discard a connection.
  - It also moves the native library from 0.4.7 to 0.5.29, on three operating systems, for no gain that is left after the points above.
- **`busy_timeout` 0 everywhere.** This is what the server effectively ran with, but `tools/seed-game-history` shares the server's client and has to wait for the server's writes. It used to set the PRAGMA itself before each operation (`withBusyTimeout`), on the connection the next operation was about to take over; with a connection per transaction that no longer reaches a transaction. One rule in the client serves both, and the tool's wrapper is removed.
- **Make the second writer in a process wait in JavaScript** (a queue in front of write transactions). Not done here: it changes behaviour rather than keeping it. A transaction body that writes through `db` instead of `tx`, or opens a second transaction, fails at once today and would deadlock behind such a queue.

**Consequences:**
- A server write now waits up to `SQLITE_BUSY_TIMEOUT_MS` (default 5000) for a lock another process holds, with the event loop blocked for the wait. Before, only statements issued before the first transaction did. This is what lets `pnpm seed:history` run beside the server without either side failing. A process that holds the write lock for a long time stalls the server for the timeout on every write; lower the value to bound that.
- Inside one process nothing changes for the loser of a race: `SQLITE_BUSY` at once, and no retry. What changes is what follows: the next write is no longer lost.
- With a timeout above 0, the client must be the only one its process has on the database file. A second client's transaction would be a lock "of another process" that never ends.
- The client relies on libsql's local client being synchronous: the statements from a connection's `PRAGMA` to its `BEGIN` are issued with no `await` between them, so no other transaction of the client can start in between. A driver whose `execute` yields first (0.18 awaits its pool) breaks that, and `tests/db/sqlite-client.test.ts` ("two transactions begun in the same tick") fails.
- A connection is opened per transaction. 0.14 already opened a new one after every transaction, so the cost is the same.
- A private in-memory database (`:memory:` without `cache=shared`) is refused: a transaction's connection would open a different, empty database. `normalizeLibsqlUrl` already rewrites `DATABASE_URL=:memory:`.
- The CodeQL query `raw-sql-outside-allowlist` allows `db/sqlite-client.ts`, which issues the PRAGMAs and transaction control and forwards Drizzle's statements.

**Not covered:** `scripts/bootstrap-dev.mjs` and three older test files (`f4-holding-writes-relative`, `f26-unique-constraint-detection`, `system-settings`) still create a plain `@libsql/client` client. Each is a short-lived process that runs few transactions.

**Revisit when:** `@libsql/client` can run setup on every connection it opens and discards (or resets) a connection after `SQLITE_BUSY`, or the server needs more than one process on the database.

---

## ADR-024: Benchmarks with Vitest bench and autocannon; CI Checks They Run, Not How Fast

**Date:** 2026-12-19
**Status:** Accepted

**Decision:** The repo carries a benchmark suite in two layers. In-process code — services, routes through `app.inject`, the database client, the limits layer, the WebSocket registries, the workers, and the frontend's pure logic — is timed with Vitest's `bench` mode, in `packages/server/bench` and `packages/frontend/bench`. A real server process is put under load by `packages/server/bench/load`: HTTP scenarios driven by `autocannon`, and WebSocket scenarios driven by the `ws` package the server already depends on. `pnpm bench` and `pnpm bench:load` run them, save a labelled result, and compare a later run against one. CI runs `pnpm bench:smoke`, which executes every benchmark once and every load scenario for a second, and compares no timings.

**Reason:** A change to how the server talks to SQLite (ADR-023) had no number to stand on: nothing in the repo could say whether it, or any other change, made the app faster or slower. The suite covers every area rather than the one under review so that it is still the tool to reach for at the next such change.

**How it is held together:**
- **DB-bound benchmarks use the production client**, the `db` singleton from `src/db/index.ts`, on a fresh SQLite file per bench file — not the test fixture's client. The client is what such a change replaces, so the fixture's would measure nothing. `BENCH_DATABASE_URL` points the same suite at Postgres.
- **Data is seeded through the real services** (`GameLifecycle`, `executeTrade`, `placeWorkingOrder`), so `portfolios` and `cash_balance` keep their single writers (ADR-020, ADR-022). Backdated snapshot history is the exception: it is inserted directly, as `tools/seed-game-history` does.
- **A benchmark that times an error is a failed run.** Every DB and HTTP benchmark checks its result and throws; every load scenario fails on a connection error, a non-2xx response, or a frame that never arrived. Vitest reports a throwing benchmark as an empty row and still exits 0, so `scripts/bench.mjs` reads the JSON report and fails on any benchmark without samples.
- **The load server is a process of its own**, started the way the e2e suite starts it (mock stock, market and LLM backends; logging, rate limits and user limits off), so the load client never shares its event loop.
- **No production code changed for it**, beyond exporting three pure frontend helpers that were unreachable.

**Alternatives considered:**
- **tinybench or mitata on their own** — rejected. Vitest's bench mode is tinybench with the repo's existing transform, aliases and config, and adds JSON output and a compare mode. mitata has more precise timers for micro-benchmarks, which is not where this app spends its time.
- **k6** — rejected. It is a Go binary every contributor and the CI image would have to install, and its scenarios are written against its own JavaScript runtime, so they could not import the project's seed helpers or types.
- **Artillery** — rejected. Its scenarios are YAML with a plugin model; the per-connection logins and the place-then-cancel pair are a few lines of TypeScript with autocannon.
- **A hosted comparison service (CodSpeed)** — rejected for now. It would send every pull request's timings to a third party to solve a problem — noisy shared runners — the project avoids by not timing in CI at all.
- **Gating CI on timings** — rejected. A shared runner's variance is larger than most regressions worth catching, so the gate would be either loose enough to pass anything or flaky.

**Consequences:**
- Vitest's `bench` is marked experimental and may change outside SemVer. Two of its behaviours are worked around today: hooks declared inside a `describe` do not run in bench mode (every bench file seeds in a file-level `beforeAll`), and the swallowed errors above. A Vitest upgrade needs a `pnpm bench:smoke` before it merges; CI runs one.
- The figures are for comparing two builds on one machine. The load server runs without logging, rate limits or real upstreams, so its requests per second are not a capacity figure for production.
- A regression is only caught if someone runs the suite. `docs/benchmarks.md` says when to: before merging a change to the database client, the order paths, the poller or the leaderboard.
- `autocannon` and `@types/autocannon` are new server devDependencies.

**Amended 2026-12-19 (Vitest 5):** the bench API did change shape, with the upgrade to Vitest 5. `bench` is no longer exported: it is a fixture handed to a test, a benchmark is registered and then run with `.run(options)`, and the JSON output and the compare mode are gone. The suite stays on Vitest. Hooks declared inside a `describe` now run, so seeding in a file-level `beforeAll` is a convention and no longer a workaround; the rest changed as follows:
- **Each package has one `bench(name, fn, options)` helper** (`bench/helpers/bench.ts`, `frontend/bench/bench.ts`) that is the test around one row, so the bench files kept their rows and only changed an import. A row that throws now fails its test and the exit code.
- **The helper decides whether a row is async, not tinybench.** tinybench 6 calls a function not declared `async` once to see whether it returns a promise, before `setup` and without waiting for it; that call then overlaps the timed ones, and two write transactions at once fail with `SQLITE_BUSY`. The helper makes the call after `setup`, awaits it, and passes the answer on, which is what tinybench 2 did.
- **Results come from Vitest's JSON reporter**, and `scripts/bench.mjs` prints the `--compare` table from two such files. It still fails a run on a test that timed nothing, which is now a test in a bench file that never ran a benchmark. A result saved under Vitest 4 cannot be read.
- **`benchOptions()` states the minimum iterations** (10, after 5 of warmup). They were tinybench 2's defaults; tinybench 6 raised them to 64 and 16, which turned a row of most of a second into a minute.

**Revisit when:** a dedicated, quiet runner is available (timings could then be tracked per commit), or Vitest's bench API changes shape.

**See also:** `docs/benchmarks.md`; ADR-023.

---

## ADR-025: 23/5 Trading — One Clock Schedule, Session Prices, and a Fill Gate

**Date:** 2026-12-02 (revised 2026-12-18, when the branch was merged with main)
**Status:** Accepted

**Context:** Nasdaq and NYSE Arca started 23/5 trading on Sunday 2026-12-06 at 21:00 ET. The week runs Sunday 21:00 to Friday 20:00 ET: night 21:00–04:00, pre-market 04:00–09:30, regular 09:30–16:00, after-hours 16:00–20:00, and a pause from 20:00 to 21:00. A night session belongs to the trading day it leads into and runs only when that day is a business day. The official close is still the 16:00 auction. Before this change the code had no night state, kept its clock schedule in two places, and — with `MARKET_HOURS_INCLUDE_EXTENDED=true` — filled pre-market and after-hours orders at the last regular-session price, because the Yahoo provider read only `regularMarketPrice`.

**Decision:** Support "23/5 where prices exist". An order fills in a session only at a price printed in that session. The night session is recognised everywhere, and it fills only when the provider returns a price printed that night; otherwise the order waits like any closed-market order.

**One schedule.** `sessionWindowAt(now)` in `services/market-calendar.ts` is the only clock: it returns the session and the instant it began, and knows the pause, weekends, NYSE holidays, and the "night only before a business day" rule. `MarketState` gains `OVERNIGHT`.

**Status is the schedule first, the upstream inside the day.** `ScheduledMarketStatus` wraps the cached Yahoo or Alpaca status. The schedule answers `OVERNIGHT` and `CLOSED` itself and asks the upstream only inside the 04:00–20:00 trading day, where the upstream still decides, so half-days and unscheduled closures come through. If the upstream fails there, or Yahoo's probe quote is stale or names no session, the schedule answers. A session also opens on the clock: when the upstream still reports an earlier stage of the day than the schedule (`PRE` at 09:30, `PREPRE` at 04:00, `REGULAR` at 16:00), the schedule answers, because the upstream answer is cached and lags a boundary by a minute or two, and the fill gate would refuse a regular-session price against a stale `PRE`. A later stage (`POST` at 13:05 on a half-day) or `CLOSED` stays the upstream's. The wrapper sits outside the status cache: a session boundary is a clock fact, and a cached upstream answer must not carry the old session across it. Every answer that names a trading session also carries `sessionStart`, the instant the schedule says that session began. `onSchedule` (`providers/market-status/factory.ts`) builds this stack; a mock status is cached but not put behind the schedule, because its session is what a test set. A status the trade route or the worker still cannot read (anything but a provider failure) means closed: the order is queued, never filled on a guess.

**Quotes say which session their price is from.** `StockQuote` gains `priceAt` (when the price was printed) and `priceSession`. With `MARKET_HOURS_INCLUDE_EXTENDED` on, `YahooProvider` returns the newest of the regular, pre-market and after-hours prints. `priceSession` comes from the **field** the price was read from, not from its timestamp: Yahoo stamps the regular close at or after 16:00:00 (SPY 16:00:00, F 16:04:14 on 2026-12-02), so a timestamp alone would pass the close off as an after-hours print. Yahoo has no overnight field; its client library documents that the after-hours fields carry the overnight price, so a print whose time falls in a night window is labelled `OVERNIGHT`. `change` and `changePercent` always describe the regular session (Discover, the analysis prompt, the ticker tape and search rely on that); `StockDetails` carries the session's own move as `sessionChange` / `sessionChangePercent`. With the option off, quotes are what they were. Both new fields are columns on `stock_price_cache`, written in the same statement as the price they describe.

**The fill gate.** Outside the regular session a fill needs `priceSession` equal to the open session (when the provider names one) **and** `priceAt` no older than the status's `sessionStart` (`hasSessionPrice`, `services/trading-hours.ts`). The gate reads the session's start from the status it is given and never from the clock, so a status with no `sessionStart` fills nothing. Otherwise the symbol is treated as closed: the order is queued under `MARKET_HOURS_MODE=pending`, refused with `409 NO_SESSION_PRICE` under `disabled`, and skipped by the order sweep (`sweepOpenOrders`, which drops a refused quote like a missing one) until a later tick. The `202` answer to a queued order says which it was (`waitingFor`: `market_open` or `session_price`), and the toast is written from that. The regular session, `instant` mode and the admin force-execute are unchanged.

**Policy.** `MARKET_HOURS_INCLUDE_OVERNIGHT` (live, default `false`) counts the night session as open, and is effective only together with `MARKET_HOURS_INCLUDE_EXTENDED`. It is the off-switch if night prints turn out thin or wrong, so it switches them off everywhere: while it is off the Yahoo provider skips a print it would label `OVERNIGHT`, and quotes, valuation and the chart stay on the last regular or after-hours price through the night. `GET /market/status` returns `tradingOpen`, the policy applied to the current state, so the client does not re-derive it.

**An unknown `marketState` no longer breaks quotes.** `yahoo-finance2` validates `marketState` against a six-value enum, and a validation failure used to become `PROVIDER_ERROR` for every quote. The provider now recovers the raw rows whenever one of them carries a `marketState` outside that enum, logs the value once, and type-checks every field it reads from them; every price it returns is checked finite and positive. A quote with an unknown state carries no `marketState`, and the price cache drops the state it remembered for that symbol, so the status falls back to the schedule instead of repeating the last known session.

**Alternatives considered:**
- **Timestamp-only gate** (`priceAt` ≥ session start) — rejected. The 16:00+ stamp on the regular close passes it.
- **Trust the upstream state at night** — rejected. Yahoo's night states were `POSTPOST`/`PREPRE` before the launch and are unverified after it; Alpaca's clock has no night state.
- **Mirror the exchanges' limit-only rule for the night session** — rejected. Business Rule 1 (market orders fill at the last price, no order book) stays; the gate already demands a real night print.
- **The gate reading the clock for the session's start** — rejected on the merge. It was a second look at the schedule beside the status the gate already had, and a mock status could not steer it: an e2e run of an extended session passed or failed by the time of day.
- **The client working out why an order was queued** from its own market status — rejected. That copy can be a minute old; the server knows which check queued the order.
- **An in-memory map from symbol to print time**, like the one used for `marketState` — rejected. An admin price override, a failed upsert or interleaved writers can pair a price with the wrong print; columns on the row cannot.
- **A second price source for nights** (Alpaca's overnight feed) — not built. The night data check below says Yahoo is not enough, so this is what night trading needs.

**Consequences:**
- **Valuation follows the session price.** With extended hours on, the leaderboard, portfolio snapshots and final standings value holdings at pre-market and after-hours prints — and at night prints when the night option is on too — because they read `stock_price_cache.price`. That is consistent with fills. Turning the option on mid-game changes the rules for every player.
- **Yahoo has no night prices, so the night option ships off.** Checked on Friday 2026-12-18, twelve days after the launch: Yahoo's chart for SPY and F (15-minute bars, `includePrePost`) has no bar between 20:00 and 04:00 ET for the nights of Dec 16 and Dec 17, its trading periods are still `pre`/`regular`/`post`, and a quote has no overnight field. `quote()` passes the library's validation and reports `POSTPOST` after 20:00. Not yet observed, because Friday night has no session: whether `postMarketTime` advances during a live night. With the option on and no night prints, every night order waits for the morning while the sweep quotes its symbol each tick, and the pill reads NIGHT SESSION as open. Keep `MARKET_HOURS_INCLUDE_OVERNIGHT` off on Yahoo.
- **The schedule does not model half-days.** Under Yahoo status the early close comes from Yahoo, and the gate's `priceSession` check keeps the 13:00 close from filling as an after-hours price. Under `static` status a half-day is not seen.
- **Alpaca quotes carry no `priceAt`,** so under `STOCK_PROVIDER=alpaca` nothing fills outside regular hours.
- **Deployment.** No proxy route or process change. One optional environment variable, and one migration (two nullable columns) that runs at boot. Both options are live, so an admin turns them on in `/admin/config`.

**Revisit when:** night trading is wanted (add a night price source — Alpaca has an overnight feed, 15 minutes delayed on its free plan — and only then turn the option on), or half-days need to be right under the `static` status provider.

**See also:** `docs/design.md` → Trading sessions; issue #46.
