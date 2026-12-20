# Observability

MarketTrader emits OpenTelemetry **traces, metrics, and logs** over OTLP/HTTP, from both the
server and the browser. The design rationale is ADR-015 in `docs/technical-decisions.md`.

Everything here is **off by default**. The server emits nothing unless
`OTEL_EXPORTER_OTLP_ENDPOINT` is set; the SPA emits nothing unless `VITE_OTEL_EXPORTER_URL` was
set at build time.

---

## Seeing the output

Everything below is emitted over OTLP/HTTP to whatever `OTEL_EXPORTER_OTLP_ENDPOINT` names.
Any OTLP-capable collector works; a single-container option is `grafana/otel-lgtm`, which
bundles Prometheus, Tempo and Loki behind a collector with Grafana in front.

```
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
VITE_OTEL_EXPORTER_URL=/otel
```

Set both in the workspace-root `.env`. The first is read at runtime by the server; the second
is a **build-time** constant baked into the SPA bundle.

> On Windows, set these in `.env` rather than inline on a Git Bash command line. MSYS rewrites
> arguments that look like absolute paths, so `VITE_OTEL_EXPORTER_URL=/otel pnpm dev` bakes
> `C:/Program Files/Git/otel` into the bundle.

The collector deployment and its dashboards are maintained outside this repo, alongside the
rest of the deployment configuration.

### What to look for

- **Traces** — a browser click produces one trace spanning the SPA's `fetch` span, the server's
  `GET /games/:id` span, the `handler` span, `trade.execute`, and the undici span for the
  upstream quote fetch.
- **Metrics** — `markettrader_*` for domain metrics, `http_client_request_duration_seconds`
  for upstream calls, `markettrader_web_vitals_*` from the browser.
- **Logs** — `{service_name="markettrader-server"}`. Every request log carries `trace_id`, so a
  log line pivots to its trace. `{service_name="markettrader-frontend"}` holds uncaught browser
  errors.
- **A stuck order** — the settler logs `pending order failed to settle; left pending` or
  `working order failed to fill; left working` at error level, with the `tradeId`, when one order
  fails for a reason that is not an ordinary refusal. The order is left open and retried next
  tick, so the line repeats every tick until it is dealt with. A `HoldingInvariantError` here
  means a holding's `reserved_quantity` no longer matches its open sell orders: stop and look,
  rather than cancel the order (`docs/design.md` → Holdings and open sell orders).

---

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | *(empty)* | Base OTLP/HTTP endpoint. **Empty disables all server telemetry.** No signal path — `/v1/traces` etc. are appended. |
| `OTEL_SERVICE_NAME` | `markettrader-server` | `service.name` on every signal. |
| `OTEL_METRIC_EXPORT_INTERVAL_MS` | `60000` | Metric push interval. |
| `OTEL_LOG_LEVEL_MIN` | `info` | Minimum pino level shipped over OTLP. Lower levels still reach journald. |
| `LOG_VERBOSE` | `false` | `true` logs two records per request ("incoming request", "request completed") instead of one, and prints full objects in development. See *Request logs*. |
| `VITE_OTEL_EXPORTER_URL` | *(empty)* | Build-time. Base path the SPA posts to, normally `/otel`. |

Other standard `OTEL_*` variables (`OTEL_TRACES_SAMPLER`, `OTEL_EXPORTER_OTLP_HEADERS`, …) are
read by the SDK directly and are deliberately not redefined in `env.ts`.

Every signal carries the ADR-014 build stamp as resource attributes — `service.version` and
`git.commit` — so a metric spike can be tied to a specific deploy.

---

## Metric catalogue

| Metric | Type | Attributes |
|---|---|---|
| `markettrader.trades.executed` | Counter | `side`, `mode` (`immediate`/`resting`). `resting` is every fill of an order that waited: triggered limit/stop/bracket orders, admin force-executes, and — since v1.5.0 — market-closed orders settling at the open, which were not counted before |
| `markettrader.trade.duration` | Histogram (ms) | `side` |
| `markettrader.trades.rejected` | Counter | `reason` (e.g. `INSUFFICIENT_FUNDS`, `MARKET_CLOSED`, `NO_SESSION_PRICE` — an extended session is open but the symbol has not traded in it) |
| `markettrader.provider.requests` | Counter | `provider`, `operation`, `outcome` (`ok`/`error`/`rate_limited`) |
| `markettrader.provider.duration` | Histogram (ms) | `provider`, `operation` |
| `markettrader.quote_cache.lookups` | Counter | `result` (`hit`/`miss`/`stale`) |
| `markettrader.ws.clients` | UpDownCounter | `scope` (`game`/`global`) |
| `markettrader.worker.ticks` | Counter | `worker`, `outcome` |
| `markettrader.worker.duration` | Histogram (ms) | `worker` |
| `markettrader.pending_orders.settled` | Counter | `outcome` (`filled`/`cancelled`/`triggered`/`expired`) |
| `markettrader.achievements.unlocked` | Counter | `achievement`, `rarity` |
| `markettrader.events.emitted` | Counter | `type` |
| `markettrader.limits.denied` | Counter | `limit` (a `LimitKey`, or `ip:<METHOD /route>` for the per-IP route limits) — never a user id; per-user denials are in `limit_denials_hourly` |
| `markettrader.analysis.requests` | Counter | `outcome` (`cache`/`shared`/`generated`/`pending` (answered 202)/`failed`/`limited`/`capacity`/`unavailable`/`in_progress`/`disabled` (no LLM configured)/`error` (unknown symbol, price-provider trouble)) |
| `markettrader.analysis.duration` | Histogram (ms) | `outcome` (`ok`/`error`) — one generation, inputs and LLM call together |
| `markettrader.analysis.breaker.trips` | Counter | `reason` (the `LlmError` code: `AUTH`/`NO_CREDITS`/`SPEND_LIMIT`/`RATE_LIMITED`/`BAD_REQUEST`) — each time analysis was paused for everyone |
| `markettrader.llm.requests` | Counter | `provider`, `outcome` (`ok`/`timeout`/`rate_limited`/`no_credits`/`auth`/`spend_limit`/`bad_request`/`refused`/`truncated`/`invalid_output`/`upstream_error`/`aborted`) |
| `markettrader.llm.duration` | Histogram (ms) | `provider` |
| `markettrader.llm.tokens` | Counter | `direction` (`prompt`/`completion`) |
| `markettrader.web_vitals.{lcp,cls,inp,fcp,ttfb}` | Histogram | `rating` |

### Querying these in Prometheus

Dots become underscores, counters gain `_total`, histograms split into `_bucket`/`_sum`/`_count`
— **and the unit is appended to the name**. That last part is easy to miss and is the usual
reason a hand-written query returns nothing:

| Instrument shape | Series |
|---|---|
| Counter, no unit | `markettrader_trades_executed_total` |
| Histogram, unit `ms` | `markettrader_trade_duration_milliseconds_{bucket,sum,count}` |
| UpDownCounter | `markettrader_ws_clients` — a plain gauge, no `_total`, never `rate()` it |
| Histogram, unit `1` (CLS only) | `markettrader_web_vitals_cls_{bucket,sum,count}` — no suffix |

Resource attributes are promoted to real labels, so `service_name`, `service_version` and
`deployment_environment_name` can be matched directly with no `target_info` join. `git_commit` is
the exception — it lives on `target_info` only.

**There is no HTTP server metric.** `@fastify/otel` emits spans and never touches the metrics
API. Request rate, error rate and latency for inbound HTTP therefore come from Tempo's
`span-metrics` generator: `traces_spanmetrics_calls_total` and `traces_spanmetrics_latency_bucket`,
labelled `service` / `span_name` / `span_kind` / `status_code`. Two traps follow from that:

- Those series use **`service`**, while every application metric uses **`service_name`**.
- Span metrics and undici are in **seconds**; every application histogram is in **milliseconds**.

**Symbols are deliberately not metric attributes.** The symbol universe is unbounded and would
blow up cardinality. Symbols appear on spans, which are not aggregated. Model ids are kept off
metrics for the same reason (`ANALYSIS_MODEL` is free text, and `openrouter/free` reports a
different backing model per call); they are span attributes too.

`analysis.breaker.trips` is the one to alert on for stock analysis: `AUTH` or `BAD_REQUEST` needs
an operator (also logged at `error`), while the others clear on their own (logged at `warn`).
`analysis.requests{outcome="capacity"}` means the global `ANALYSIS_MAX_GENERATIONS_PER_DAY`
ceiling is binding.

`quote_cache.lookups{result="stale"}` is the one to watch: `stale` means the upstream was
rate-limited and a cached price was served instead. It is the app degrading rather than failing,
and folding it into `hit` would hide an outage.

---

## What is instrumented, and how

No module patching anywhere — see ADR-015 for why that is a hard constraint rather than a
preference.

- **HTTP server spans** — `@fastify/otel`, registered in `plugins/otel.ts`. It **must** be
  registered before every route; it wraps route definitions as they are declared and cannot
  retroactively instrument earlier ones. Registering it too low yields *partial* coverage, which
  is worse than none because it looks like it works.
- **Outbound HTTP** — `@opentelemetry/instrumentation-undici`, via `diagnostics_channel`.
- **Logs** — a pino `mixin` injects `trace_id`/`span_id`, and `pino-opentelemetry-transport`
  ships records. Both are additive: stdout/journald output is unchanged, so a collector outage
  does not take the logs with it.
- **Request logs** — one `info` record per request, written when the response has been sent
  (`RequestLogController`, `observability/request-log.ts`):

  | Field | Meaning |
  |---|---|
  | `msg` | `request completed`, or `request errored` at `error` when sending the response failed |
  | `req.method`, `req.url`, `req.host` | As received. `url` includes the query string |
  | `req.route` | The matched route pattern (`/games/:id/orders`). Absent on a 404. Group by this, not `url` |
  | `req.remoteAddress`, `req.remotePort` | The client, as `TRUST_PROXY` resolves it |
  | `req.userId` | `users.id` of the authenticated account. Absent on anonymous requests |
  | `res.statusCode`, `res.contentLength` | `contentLength` in bytes, when the response set it |
  | `responseTime` | Milliseconds |
  | `reqId`, `trace_id`, `span_id` | On every record logged during the request |

  Request headers are never logged. A WebSocket upgrade that is accepted never completes as a
  request, so it is logged on arrival as `websocket upgrade`, with `req` only; one that is
  refused also gets its `request completed` record. With `LOG_VERBOSE=true` Fastify's own
  controller runs instead: an `incoming request` record on arrival (the way to see a request
  that never finishes) and a `request completed` record without `req`.

  In development the records go through `packages/server/scripts/pretty-log.mjs`, which prints
  each as one line and a request as columns — status, method, duration, path, response size,
  the first 8 characters of the user id, request id:

  ```
  [20:58:01.099] INFO: 200 GET        1ms /watchlists                        412B 3f9a2c1e req-2f
  [20:58:01.240] INFO: 422 POST      12ms /games/8c1d/orders                  87B 3f9a2c1e req-30
  [20:58:02.100] INFO:  WS GET          - /games/8c1d/live                       - -        req-33
  ```

  Status is colored by class (2xx green, 3xx cyan, 4xx yellow, 5xx red) and duration turns
  yellow at 100 ms and red at 1 s. The trace ids are hidden there; they are still exported.
- **Manual spans** — `trade.execute` (`services/trade.ts`), `provider.*`
  (`providers/cached-provider.ts`), `worker.tick` (`workers/interval-worker.ts`). Every
  background loop routes through `startIntervalWorker` (registered with `BackgroundWork`, see
  `CLAUDE.md` → Background Work), so instrumenting it once covers the price poller, the
  pending-orders settler, the portfolio-snapshot worker, the Discover worker (`worker=discover`;
  its provider calls appear as `operation=getMarketMovers`), the hourly
  `worker=stock-analysis-prune`, `worker=usage-rollup`, the 5-second `worker=indices-broadcaster`
  the WebSocket `worker=ws-heartbeat`, and the two revalidation sweeps (`worker=ws-revalidation`,
  `worker=global-ws-revalidation`). A sweep catches and logs its own failure
  (`… revalidation sweep failed`), so its ticks always record `outcome=ok`. A tick skipped because
  the previous one is still running records nothing, so a slow upstream shows as long
  `worker.duration` and fewer ticks, not as errors.
- **Stock analysis** — two manual spans, both ended in `finally`:
  - `analysis.generate` (`services/stock-analysis/service.ts`), one per fresh generation, with
    `analysis.symbol`, `analysis.model` (the configured `ANALYSIS_MODEL`), `analysis.inputs`
    (which optional inputs reached the prompt, e.g. `details,history,fundamentals` or
    `quote-only`), and `analysis.reported_model`. Cache hits and joins open no span. A generation
    that outlives its request (the POST answered 202) keeps running, so this span can end after
    its parent HTTP span.
  - `llm.complete` (`providers/llm/openrouter.ts`), its child, with `llm.provider`, `llm.model`,
    and `llm.reported_model`. Failures record the exception, whose message carries only a status
    and an error code. The `@openrouter/sdk` request beneath it uses global `fetch`, so it gets
    the usual undici span.
  - The generation's input fetches appear under `analysis.generate` as `provider.*` spans,
    including `operation=getFundamentals`.
- **Not instrumented: the database.** There is no OTel instrumentation for `postgres`
  (postgres.js) or `@libsql/client`, and `instrumentation-pg` targets `pg`, which this project
  does not use. The manual spans above cover the hot paths instead.

### Deliberate exclusions

- `/health` and `/version` are untraced (`plugins/otel.ts`). Deploy tooling and uptime monitors
  poll `/health` continuously; tracing it would bury real traffic in noise.
- The two WebSocket routes set `config: { otel: false }`. A WS upgrade is a connection that
  stays open for hours; a request span covering it would never close and would describe nothing.

---

## Browser telemetry

`packages/frontend/src/observability/otel.ts` collects document-load and fetch traces and Core
Web Vitals as metrics. Uncaught errors and unhandled rejections go to PostHog error tracking when
PostHog is configured; only when it is not does this module forward them as OTLP log records
instead (ADR-016).

It is loaded with a dynamic `import()` *after* first render, so it lands in its own chunk
(~160 kB raw, ~46 kB gzipped) rather than the entry bundle, and a failure to load can never stop
the app from starting.

Trace context propagates to the API because requests are same-origin (`API_BASE = '/api'`), so
`traceparent` rides along without a CORS preflight and the server's span joins the browser's
trace.

LCP, CLS, and INP finalize on page-hide or interaction rather than at load, so a page you only
glance at reports TTFB and FCP.

---

## The `/otel` ingress

The browser posts to a relative `/otel` path, proxied to the collector's OTLP/HTTP port:

- **dev** — the `/otel` rule in `packages/frontend/vite.config.ts` → `localhost:4318`.
- **deployed** — the reverse proxy needs an equivalent route to the collector. That is
  deployment configuration and lives outside this repo.

### It is an unauthenticated public write path

It has to be: the SPA collects Web Vitals on the login page, before anyone signs in. Any proxy
route exposing it should cap body size and request rate — without those, anyone who finds the
path can flood the metrics and log stores with junk series.

The failure mode when the route is missing is silent: browser telemetry 404s and the SPA keeps
working, so nothing surfaces the gap. Check for it explicitly rather than assuming.

---

## PostHog

Product analytics, error tracking, session replay, and a second log destination (ADR-016).
Everything is off unless its key and host are set; a missing key never throws.

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `POSTHOG_KEY` | *(empty)* | Server. Project token (`phc_…`). With `POSTHOG_HOST`, turns on server analytics, 5xx error tracking, and log export. |
| `POSTHOG_HOST` | *(empty)* | Server. Ingestion host, e.g. `https://us.i.posthog.com`. |
| `POSTHOG_LOG_LEVEL_MIN` | `warn` | Minimum pino level exported to PostHog Logs. Independent of `OTEL_LOG_LEVEL_MIN`. |
| `VITE_POSTHOG_KEY` | *(empty)* | Build-time. Project token for the SPA. |
| `VITE_POSTHOG_HOST` | *(empty)* | Build-time. Normally `/relay` (see below). |
| `VITE_POSTHOG_UI_HOST` | `https://us.posthog.com` | Build-time. Toolbar link target only. |
| `POSTHOG_PERSONAL_API_KEY`, `POSTHOG_PROJECT_ID` | *(empty)* | Build-time, optional. Upload source maps for browser error tracking. A personal key is a secret, unlike the project token. |

PostHog is always off under `NODE_ENV=test` (server) and Vitest's `test` mode (browser), and the
Playwright config pins `VITE_POSTHOG_KEY` empty, so no suite posts to the real project. Dev and
production share a project; every event carries an `environment` property to tell them apart.

### What goes where

- **Browser** (`lib/posthog.ts`): pageviews, exceptions (autocaptured, plus those caught by
  `RouteErrorBoundary`), replay, `posthog.logger` records, and the UX events only the browser
  knows — `trade_order_submitted`, watchlist actions, `user_logged_in`, `account_registered`,
  `stock_analysis_requested` (`symbol`, `surface`: `symbol_page`/`quote_dialog`).
  `identifyUser` runs on every session set; a failed refresh does not reset the person, an
  explicit logout does.
- **Server, events** (`observability/analytics.ts`): one `EventBus` subscriber, keyed by
  `users.id` — `game_created`, `game_joined` (`join_source`), `trade_executed` (`origin`; admin
  force-executes skipped), `achievement_unlocked`, `game_finished` (one per ranked player),
  `stock_analysis_generated` (`symbol`, `verdict`, `confidence`, `model`, `duration_ms`; fresh
  generations only, never cache hits or joins).
- **Server, errors** (`observability/error-capture.ts`): every 5xx, attributed to the signed-in user.
- **Server, logs** (`observability/log-transports.ts`): a second `pino-opentelemetry-transport`
  target posting to `${POSTHOG_HOST}/i/v1/logs`, independent of the collector target.

### The `/relay` ingress

The SPA's `api_host` is `/relay`, proxied to PostHog: `/relay/static/*` and `/relay/array/*` to
`us-assets.i.posthog.com`, everything else to `us.i.posthog.com`. Dev: the `/relay` rules in
`vite.config.ts`. Container: `nginx.conf`. Deployed: the reverse proxy, outside this repo.

Like `/otel` it is unauthenticated and rate-capped, but sized for replay batches. The proxy drops
cookies and forwards the client address in `X-Forwarded-For` so GeoIP resolves to the player.
Browser OTel tracing ignores `/relay`, or every replay post would become a span.

### Source maps

`vite.config.ts` adds `@posthog/rollup-plugin` only when both `POSTHOG_PERSONAL_API_KEY` and
`POSTHOG_PROJECT_ID` are set at build time; it uploads and then deletes the maps so they are
never served. The upload is done by PostHog's `hog` CLI, which the plugin depends on: its binary
arrives as a per-platform optional dependency, so nothing is downloaded or built at install or
at upload. `hog` also reports its own usage to PostHog; set `HOG_NO_TELEMETRY=1` or
`DO_NOT_TRACK=1` in the build environment to turn that off.

