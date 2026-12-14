# Grilling record: Track E post-merge review (2026-12-14)

Goal: review the merged Track E subissues (`#71` / PR `#97`, `#72` / PR `#96`, `#80` / PR `#99`, `#81` / PR `#100`, plus subsequent E.5–E.8 `#101`, `#102`, `#103`, `#107`) under `#65` against `docs/adr/0012-resilience-ha-and-log-aggregation.md`, `CODING_STANDARDS.md`, `GLOSSARY.md`, and cross-track wiring (Tracks B–D) to catch anything that escaped.

Vocabulary: `GLOSSARY.md` unchanged (no domain terms changed; Track E code and configs respect the canonical vocabulary).
Decisions recorded as ADRs: none (`docs/adr/0012-resilience-ha-and-log-aggregation.md` already matches these decisions; removing `non_idempotent` restores alignment with ADR-0012).

## Baseline facts verified before grilling (2026-12-14)

- **Track E subissues already merged:**
  - E.1 (`#71`, PR `#97`): Pino + `pino-loki`, `X-Correlation-Id` middleware, Prometheus `/metrics`.
  - E.2 (`#72`, PR `#96`): `/health/live`, degraded `/health/ready`, `SIGTERM`/`SIGINT` graceful shutdown.
  - E.3 (`#80`, PR `#99`): Multi-stage Node 24 Alpine `Dockerfile`, dual-port Nginx, HA `docker-compose.yml`, `.env.example`, Prometheus/Loki/Grafana configs.
  - E.4 (`#81`, PR `#100`): `.github/workflows/ci.yml`, `gitleaks`, Vitest `>= 50%` coverage thresholds, and recorded I7 deliberate failed-gate run + green run.
  - E.5–E.8 (`#101` / PR `#105`, `#102` / PR `#104`, `#103` / PR `#106`, `#107` / PR `#108`): `currentCorrelationId()` fallback in Booking routes, structured outbox write logging, `logger.close()` during normal shutdown, and OpenTelemetry tracing with Tempo.
- **Mechanical checks:** `.agents/skills/delivery-2-check/check.sh` passes locally (`I2`, `I4` except local `gitleaks` binary warning, `I5`, `O1`, `I7`, `I8`), though `check.sh:75` matches bare `vitest` without requiring `--coverage`.
- **Remaining gaps & escapes found during audit:**
  - `src/metrics.ts` and `src/bookings/routes.ts` return untrimmed incoming `X-Correlation-Id` headers instead of trimming them consistently with `src/messaging/envelope.ts`.
  - `src/workers/refresh-ratings.ts` still uses `console.warn` instead of Pino wired from `src/server.ts`.
  - `routeLabel` in `src/metrics.ts` and error logs in `src/errors.ts` lose `req.baseUrl` when sub-routers throw errors (recording `/:venueId` or `/` instead of `/venues/:venueId` or `/bookings`), and emit trailing slashes on router roots (`/venues/`, `/bookings/`).
  - `src/logger.ts` initializes at import time from raw `process.env.LOKI_URL` (ignoring validated `config.lokiUrl`), defines no Pino `redact` paths, and `src/server.ts` does not call `logger.close()` on fatal startup failure before `process.exit(1)`.
  - `src/health.ts` does not attach `.catch(() => {})` or `timeout.unref()` to `Promise.race([pool.query('SELECT 1'), timeoutPromise])` (unhandled rejection risk on post-timeout DB errors) and swallows DB errors without logging.
  - `src/server.ts` uses `process.once` instead of `process.on` for `SIGTERM`/`SIGINT` (second signal kills process mid-drain), runs `drainServer` outside `try/finally` (skipping worker/pool teardown on error), and opens HTTP listeners before starting RabbitMQ/workers. `src/db/pool.ts` has no `pool.on('error', ...)` handler.
  - `docker-compose.yml` leaves `stop_grace_period` at Docker's 10s default, racing `HTTP_DRAIN_TIMEOUT_MS = 10_000` + worker/pool teardown on `docker stop`; `x-places-common` omits `image:` (duplicate image tags).
  - `nginx/nginx.conf` includes `non_idempotent` in `proxy_next_upstream`, diverging from ADR-0012 and risking duplicate `POST /venues` on upstream timeout.
  - `.env.example` omits `GRAFANA_PORT` (interpolated in `docker-compose.yml`); `.gitignore` ignores only `.env` (not `.env.*` + `!.env.example` like `.dockerignore`).
  - `.github/workflows/ci.yml` provisions an unused `services.postgres` (`postgres:17`) + `DATABASE_URL` even though all 8 PostgreSQL integration tests use `@testcontainers/postgresql` (`postgres:17`), uses unpinned `npx --yes @redocly/cli`, and has no `concurrency` group.
  - Operational probes (`/health/live`, `/health/ready`, `/metrics`) run behind `requestMetrics('internal')`, creating a constant ~0.4 req/s baseline in Grafana's Request Rate panel and emitting `info` access logs to Loki every 5s per replica.

## Decisions

1. **Remove `non_idempotent` from Nginx `proxy_next_upstream`:**
   - Remove `non_idempotent` from `nginx/nginx.conf` so it matches `docs/adr/0012-resilience-ha-and-log-aggregation.md` (`proxy_next_upstream error timeout http_502 http_503 http_504`) and cannot duplicate `POST /venues` or trigger spurious `409 /problems/event-already-booked` on upstream timeouts.

2. **Drop unused `services.postgres` in CI and align docs to Testcontainers `postgres:17`:**
   - Remove the unused `services.postgres` container and `DATABASE_URL` env var from `.github/workflows/ci.yml`.
   - Record in `docs/grilling/2026-12-09-implementation-resilience-observability.md` (`## Since the session`) that CI runs the 8 PostgreSQL integration suites against isolated `@testcontainers/postgresql` (`postgres:17`) containers so Session 3 (`#57`) writes accurate wording in the Delivery 2 report.

3. **Keep operational probes instrumented in Prometheus, filter domain panels in Grafana, and demote `2xx` probe logs to `debug`:**
   - Keep `/health/*` and `/metrics` instrumented in `http_requests_total`, `http_request_errors_total`, and `http_request_duration_seconds` so probe failures (`503`) are never hidden.
   - Filter the three domain HTTP panels (Request Rate, Error Rate, p95 Latency) in `observability/grafana/dashboards/places-overview.json` with `route!~"/health/.*|/metrics"` so domain rate and p95 latency aren't skewed by 5s probes/scrapes, and add a `Replicas Up` stat panel (`up{job="places"}`) alongside `RabbitMQ Connection`.
   - Log `2xx` responses on `/health/*` and `/metrics` at `debug` (silent at default `info` level so Loki stays free of 5s chatter), while continuing to log `4xx`/`5xx` probe responses (e.g. `/health/ready` → `503`) at `warn`/`error` with `replica` and `correlationId`.

4. **Track follow-up hardening & live Compose verification as sub-issues of `#65`:**
   - `#116` (**Track E.9**): Correlation ID trimming, Pino hardening (`redact`, validated `LOKI_URL`, fatal-exit flush), Ratings worker Pino wiring, `routeLabel`/5xx route fixes, `2xx` operational log demotion to `debug`, and tests.
   - `#117` (**Track E.10**): `/health/ready` timeout safety + `503` logging, `process.on` for `SIGTERM`/`SIGINT`, `drainServer` inside `try/finally`, workers/RabbitMQ before `listen()`, `pg.Pool` error handler, and tests.
   - `#118` (**Track E.11**): Nginx `non_idempotent` removal, `stop_grace_period: 15s` + shared `image:` in Compose, Grafana domain filter + `Replicas Up`, `.env.example` `GRAFANA_PORT` + `.gitignore` `.env.*`, CI cleanup (drop unused `services.postgres`, add `concurrency`, pin `@redocly/cli` with `lint:openapi`), and `check.sh` coverage check fix.
   - `#119` (**Track E.12**, blocked by `#116`, `#117`, `#118`): Live Docker Compose HA & observability smoke test (fresh `up --build`, `down` + `up` persistence, R1 degraded readiness & outbox flush, R2 `docker kill`/`stop` failover, Grafana O1 + Loki O2 live check).

## For the report

- Update the CI section (Session 3 / `#57`) to state that GitHub Actions runs Vitest unit + real-PostgreSQL integration tests using `@testcontainers/postgresql` (`postgres:17`) containers (rather than a shared `services.postgres` container).
- Note in the Observability section (O1/O2) that Grafana's domain HTTP panels filter out `/health/*` and `/metrics` while displaying `up{job="places"}` for replica liveness, and that `2xx` probe/scrape access logs are emitted at `debug` while `4xx`/`5xx` probe failures stay at `warn`/`error` in Loki.
