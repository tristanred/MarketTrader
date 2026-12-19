# Deployment Guide — AWS EC2 (single host)

This is the smallest viable production deployment for MarketTrader: one EC2 instance running Docker Compose with Postgres + the Fastify server + an Nginx container serving the SPA. Suitable for a tournament with a handful of players. For multi-replica deployments, swap the auto-migration step (see "Migrations") and front the host with an ALB.

---

## 1. Provision the instance

| Setting | Value |
|---|---|
| AMI | Ubuntu 24.04 LTS |
| Type | `t3.small` (2 vCPU, 2 GiB RAM) — `t3.micro` works but argon2 hashes are slow |
| Storage | 20 GB gp3 |
| Security group | TCP 22 (your IP), 80, 443 |

SSH in:

```sh
ssh -i ~/.ssh/your-key.pem ubuntu@<public-ip>
```

## 2. Install Docker

```sh
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker ubuntu
exit
# log back in so the group takes effect
ssh -i ~/.ssh/your-key.pem ubuntu@<public-ip>
docker compose version  # should print v2.x
```

## 3. Clone and configure

```sh
sudo apt-get install -y git jq
git clone https://github.com/<you>/MarketTrader.git
cd MarketTrader
cp .env.example .env
```

Edit `.env`:

```sh
DATABASE_URL=postgres://markettrader:markettrader@db:5432/markettrader
JWT_SECRET=$(openssl rand -hex 32)   # paste the output
CORS_ORIGIN=https://your-domain.example.com
NODE_ENV=production
STOCK_PROVIDER=yahoo
# Optional:
# OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
# STOCK_PROVIDER=alpaca
# ALPACA_API_KEY_ID=...
# ALPACA_API_SECRET_KEY=...
# OPENROUTER_API_KEY=...   # turns on LLM stock analysis
```

Production env validation (`validateProductionEnv()` in `packages/server/src/env.ts`) refuses to start if `JWT_SECRET` is shorter than 32 chars, `CORS_ORIGIN` is the dev default, `DATABASE_URL` isn't Postgres, or Alpaca is selected (via `STOCK_PROVIDER` or `MARKET_STATUS_PROVIDER`) without both `ALPACA_API_KEY_ID` and `ALPACA_API_SECRET_KEY`.

**Keep the Postgres session `TimeZone` at `UTC`** (the `postgres:16` image default). `created_at`/`joined_at` are `timestamp` columns *without* time zone filled by `defaultNow()`, which stores session-local time, while the per-user limit windows (`limits/quota-counts.ts`) and the account-age / `Retry-After` arithmetic (`toIsoUtc` in `limits/account.ts`) build and read those values as UTC. Any other `TimeZone` shifts every rolling quota window and retry hint by the offset. Nothing checks this at boot.

**Stock analysis is off unless `OPENROUTER_API_KEY` is set** (ADR-019). Unset is not an error: the Analyze button is hidden and the endpoint answers 503. To turn it on:
- Put the key in the server's environment (`.env` here, or the service environment on a non-Docker host).
- Allow outbound HTTPS from the server to `openrouter.ai`.

Calls are attributed to the app in the OpenRouter dashboard through `HTTP-Referer`, which the server takes from `CORS_ORIGIN`. Production already requires that to be the real frontend URL. Leave `OPENROUTER_BASE_URL` and `OPENROUTER_DEBUG` unset; the client ignores both anyway.

No proxy route, timeout, CSP, or `/relay` change is needed. The browser only talks to `/api/`, and the server makes the LLM call. Free models can take close to a minute to answer (13–52 s in testing), too close to the 60 s `proxy_read_timeout` nginx applies by default on `/api/`. So `POST /stocks/:symbol/analysis` waits at most `ANALYSIS_RESPONSE_WAIT_MS` (default 25 s), then answers 202 and lets the client poll while the generation finishes in the background. `ANALYSIS_TIMEOUT_MS`, the deadline on the call itself, is not bound by the proxy. **`ANALYSIS_RESPONSE_WAIT_MS` must stay under the proxy's `proxy_read_timeout`**, both the container `nginx.conf` and any proxy in front of it. The admin panel refuses values over 50 s, and the service caps an environment value at 50 s too.

## 4. Bring up the stack

```sh
docker compose up -d --build
```

What happens:

1. `db` (Postgres 16) starts; health-checks via `pg_isready`.
2. `server` waits for db, runs Drizzle migrations from `packages/server/drizzle/pg/` on startup (idempotent — tracked in `__drizzle_migrations`), seeds the first administrator if the database has none, then binds `:3000` (internal only).
3. `web` (Nginx) serves the static SPA bundle on `:80` and proxies `/api/*` and `/api/games/*/live` (WebSocket) to `server:3000`.

> **WebSocket credentials ride in `Sec-WebSocket-Protocol`, not the URL.** Any reverse proxy in
> front of the API must pass that header through on the upgrade request *and* pass the server's
> echoed value back on the 101 response — browsers fail the handshake otherwise. Nginx does both
> by default; a proxy that whitelists headers needs it added explicitly. Server and frontend must
> ship together: there is no query-string fallback.

Tail the logs:

```sh
docker compose logs -f server
```

### The first administrator

On a database with no admin, the server creates an `admin` account with a
randomly generated password and prints it to stdout once, before it starts
accepting requests:

```
================================================================
  MarketTrader — administrator account created

    username: admin
    password: <32 random characters>
```

Capture it from `docker compose logs server` on first boot. The app shows it
once and never again: subsequent boots find the existing admin and leave it
alone — no second account, no password reset. If a non-admin account already
holds the name `admin`, that account is *not* promoted; the seed uses
`admin-<hex>` instead and the banner names it.

**Rotate it.** The banner goes to stdout, so it stays in `docker compose logs`
for as long as the log is retained. Sign in, open the admin panel's Users page,
and reset the admin's own password (`POST /admin/users/:id/reset-password` — an
admin may target itself). There is no self-service password change outside the
admin surface.

Registering through the app grants no privileges to anyone. Every further
administrator is added by an existing one.

**If you miss the banner** — log rotation, lost scrollback, a crash right after
the seed committed — the account exists with a password nobody knows. It is
recoverable: the seed decides by group membership, not by username, so deleting
the admin's `user_groups` row makes the next boot seed a fresh administrator.
The orphaned account stays behind and should be deleted from the admin panel
afterwards.

## 5. TLS

The compose file ships HTTP-only. Two production options:

**A. AWS Application Load Balancer (recommended)**

Put an ALB in front of the instance, attach an ACM cert, target group on TCP 80. ALB handles TLS termination; the instance never sees HTTPS. Set `CORS_ORIGIN=https://your-domain.example.com` — that's what the browser sees.

**B. Certbot + Nginx**

Add a certbot container to the compose file, mount `/etc/letsencrypt`, point the Nginx server block at the issued cert, and add `listen 443 ssl;`. Out of scope for the bootstrap guide.

## 6. Smoke test

Check the API answers, then that a registration round-trips:

```sh
curl -fsS http://<public-ip>/api/health

# Generate the password per run. Never commit a literal here: this account is
# created on the live host, and a password in the repo is a working credential.
SMOKE_USER="smoke-$$"
SMOKE_PASS=$(openssl rand -hex 24)

TOKEN=$(curl -fsS -X POST http://<public-ip>/api/auth/register \
  -H 'content-type: application/json' \
  -d "{\"username\":\"$SMOKE_USER\",\"password\":\"$SMOKE_PASS\"}" \
  | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')

curl -fsS http://<public-ip>/api/games -H "authorization: Bearer $TOKEN"
```

Registration grants no privileges, so this account is unprivileged — but it does
leave a real user row behind. Delete it afterwards from the admin panel
(`/admin/users`) or with `DELETE /api/admin/users/<id>` as the seeded admin.

Exit code 0 on all three calls means the round-trip works.

## 7. Routine operations

| Action | Command |
|---|---|
| Pull a new release | `git pull && docker compose up -d --build` |
| Tail server logs | `docker compose logs -f server` |
| Open a psql shell | `docker compose exec db psql -U markettrader` |
| List tables | `docker compose exec db psql -U markettrader -c '\dt'` |
| Stop the stack | `docker compose down` (data persists in `postgres_data` volume) |
| Wipe data | `docker compose down -v` (irreversible) |

### Migrations

Migrations live in `packages/server/drizzle/pg/`. They run automatically when the `server` container starts. To add a migration during development:

```sh
DATABASE_URL=postgres://... pnpm --filter server db:generate
git add packages/server/drizzle/pg/
```

The next `docker compose up --build` picks it up. For multi-replica deployments, set `RUN_MIGRATIONS=false` (not yet wired) and run `pnpm --filter server db:migrate` as a separate pre-deploy step.

### Graceful shutdown

`docker compose stop server` sends SIGTERM. The server stops accepting connections and lets requests in flight finish, stops every background loop (each waits for a tick it is in the middle of), waits for the event handlers those ticks and requests started, closes the Postgres pool, and exits within 10s. After that it's force-killed.

### Rollback

```sh
git checkout <previous-tag>
docker compose up -d --build
```

The Postgres volume persists across container rebuilds, so the rollback is cheap as long as schema changes are backwards-compatible (additive). For destructive schema changes, take a `pg_dump` first.

### Releases that convert data

Most releases only add tables or columns, and the paragraph above holds. A release that changes what existing rows **mean** is different: the previous build cannot run on the converted data, so "check out the old tag" is not a rollback by itself. Such a release says so in its changelog. v1.5.0 is the first (ADR-020): `portfolios.quantity` changes from "shares not in an open order" to "shares owned".

The conversion runs automatically at first boot, after migrations and before the server accepts anything, in one transaction. It is idempotent (a marker row in `system_settings` makes later boots skip it) and it refuses to guess: if a position's trade history does not reconcile with its stored shares, nothing is written and the process exits. For a deployment with data you care about, run it by hand so you can look at the result before the app starts:

1. Stop the server. Nothing may write to the database during the conversion.
2. Back up the database (`pg_dump`, or a copy of the SQLite file with the server stopped).
3. Build the new release, then run migrations and the conversion only:

   ```sh
   node dist/index.js --migrate-only
   ```

   It prints the migrations applied, one line per rebuilt position (shares owned, shares reserved, average cost, open date), and `reservation check: ok`. It exits non-zero if any holding's reserved count disagrees with its open sell orders. A second run prints "already applied".
4. Check what it printed against what you expect — each player's total value is the same before and after — then start the new build.

If step 3 fails or the result looks wrong, restore the backup and start the **old** build.

**Undo, once the new build has run.** Stop the server, then either restore the backup, or — to keep trades made since — put the data back in the old shape and start the old build:

```sql
UPDATE portfolios SET quantity = quantity - reserved_quantity, reserved_quantity = 0;
DELETE FROM portfolios WHERE quantity = 0;
DELETE FROM system_settings WHERE key = 'data_migration.reserved_quantity';
```

This restores what the old build expects, with one known loss: a holding whose shares are all in orders is deleted again, as the old build would have had it, and the old build hands such shares back at the order's trigger price on cancel. The `reserved_quantity` column and its CHECK can stay; the old build ignores them.
