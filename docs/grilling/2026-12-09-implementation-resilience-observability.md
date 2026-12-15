# Grilling record: Implementation, resilience, observability & CI (2026-12-09)

Goal: resolve issue #56 (Session 2 following `docs/grilling/2026-12-09-delivery-2-roadmap.md` and `docs/grilling/2026-12-09-contracts-and-security.md`): settle all internal engineering decisions for Places (resilience patterns, observability patterns, PostgreSQL schema and migrations, operational endpoints, secrets hygiene, Docker/Compose topology, and CI pipeline) and partition the Delivery 2 backlog into assignable PR tracks across all 5 team members.

Vocabulary: `GLOSSARY.md` unchanged (no domain terms changed in Session 2).
Decisions recorded as ADRs: `docs/adr/0012-resilience-ha-and-log-aggregation.md`.

## Baseline facts verified before grilling (2026-12-09)

- **Team & repository access:** All 5 members listed in `report/pandoc.yaml` already have write/admin access on `Alef-Keuffer/feup.devops.places` (and admin on `FEUP-DevOps-26-27/feup.devops.places`): `@Alef-Keuffer`, `@daaniellaleon`, `@almahmudsarker`, `@SergioAlmeida29`, and `@APimenta4`. Current git history has commits from Alef (125) and Daniella (2); Al Mahmud, Sergio, and Afonso have 0 commits so far (needed for rubric **I8**).
- **Venue `address` vs `coordinates`:** Both are required by Delivery 1 (`FR-1` in `report/1-application-requirements.md` and `openapi.yaml`): `address` (`street`, `postalCode`, `city`) serves Tickets (G3, `US-12`) and `city` search (`FR-11`), while `coordinates` (`latitude`, `longitude`) comes directly from the original problem notes (`devops-places.md`, for concrete map-pin location; distance search stays out of scope).
- **Local reference books (`docs/books/` in the primary checkout, gitignored):** Already holds Richardson (*Microservices Patterns*, 2019 + 2nd ed. MEAP), Newman (*Building Microservices*, 2nd ed., 2021), and Wiegers & Beatty (*Software Requirements*, 3rd ed., 2013).

## Decisions

1. **Resilience patterns for R1 & R2 (`docs/adr/0012-resilience-ha-and-log-aggregation.md`).**
   - **R1 — Transactional Outbox + RabbitMQ publisher confirms & exponential-backoff reconnect** (protects against RabbitMQ outage):
     - Outbox polls every `1000 ms` (batch `50`, ordered by `seq ASC`), waits up to `5000 ms` for RabbitMQ publisher confirms, and reconnects on broker drop using exponential backoff (`1s → 2s → 4s → …` capped at `30s`, with jitter).
     - Live demo: `docker stop rabbitmq` → `POST /bookings` still commits `201` and buffers in `outbox` (`places_outbox_pending` increments); `docker start rabbitmq` → relay reconnects automatically and flushes `BookingConfirmed`.
   - **R2 — Multi-replica HA behind dual-port Nginx + probes + graceful shutdown + outbox leader failover + competing consumers** (protects against Places replica failure):
     - Two replicas (`places-1`, `places-2`) with `restart: on-failure` behind Nginx exposing `:8080` (public Gateway-facing ingress → `:3000`, strictly `/venues*` + RS256 Bearer JWT) and `:8081` (internal ingress → `:3001`, `/venues*`, `/bookings*`, `X-Service-Name`).
     - Nginx fails over via `proxy_next_upstream error timeout http_502 http_503 http_504` (`max_fails=1 fail_timeout=5s`).
     - Dedicated PostgreSQL session connection holds `pg_try_advisory_lock(hashtext('places_outbox_relay'))` for single-leader outbox publishing; on replica crash, PostgreSQL releases the session lock automatically on TCP disconnect and the surviving replica acquires it on its next 1s tick.
     - Both replicas consume `places.event-cancelled` as competing consumers with manual acknowledgements.
     - Graceful shutdown (`SIGTERM`): immediately flip `draining = true` (`/health/ready` → `503`), stop accepting new connections, drain in-flight HTTP requests (10s max), stop outbox relay, cancel RabbitMQ consumer, close PostgreSQL pool, exit `0`.
     - Live demo: `docker kill places-1` proves automatic self-healing (`restart: on-failure`, exit `137`) + zero failed requests + instant outbox lock failover; `docker stop places-1` proves graceful `SIGTERM` drain + sustained single-replica operation.
   - **Degraded readiness:** `/health/live` returns `200` while alive and not shutting down. `/health/ready` runs `SELECT 1` (`1000 ms` timeout) and returns `503` while draining or if PostgreSQL is unreachable; when PostgreSQL is up and RabbitMQ is down, `/health/ready` returns **`200`** with `{ status: "ok", dependencies: { postgres: "up", rabbitmq: "degraded" } }` so Nginx keeps routing Bookings during the R1 broker-outage demo.
   - **Built-in 3rd safeguard (`docs/adr/0002-cached-venue-rating.md`):** `refreshRatings` runs every 5 minutes (configurable via `RATINGS_REFRESH_INTERVAL_MS`) with a `3000 ms` HTTP timeout (`AbortSignal.timeout`), retains cached PostgreSQL Ratings on failure/timeout, and skips cleanly when `REVIEWS_URL` is unset.

2. **Observability patterns for O1 & O2 (`docs/adr/0012-resilience-ha-and-log-aggregation.md`).**
   - **O1 (mandatory):** `/metrics` (`prom-client`) on each replica's internal listener (`:3001`) exposing `http_requests_total`, `http_request_errors_total` (`4xx`/`5xx`), `http_request_duration_seconds` (histogram), `places_outbox_pending` (gauge), and `places_rabbitmq_connected` (gauge). Prometheus scrapes `places-1:3001` and `places-2:3001` every `5s`. Committed Grafana dashboard JSON auto-provisioned with request rate, error rate, p95 latency, outbox pending depth, and a Loki logs panel.
   - **O2 (second pattern):** Structured JSON logging (Pino) + `X-Correlation-Id` propagation (generated if absent, echoed on every HTTP response, and attached to HTTP, SQL, outbox, and consumer logs) shipped directly to Loki via `pino-loki` (optional `LOKI_URL`, still logging JSON to stdout — no Promtail/Alloy container or Docker socket mount). Answers live in Grafana: *"Why did request `<correlation-id>` fail, which replica handled it, and did its outbox message reach RabbitMQ?"*

3. **PostgreSQL schema, dates, money, and startup migrations (`docs/adr/0003-postgres-exclusion-constraint.md`, `docs/adr/0010-typescript-node-postgres-sql.md`).**
   - Three tables: `venue`, `booking` (`btree_gist` exclusion on `(venue_id WITH =, days WITH &&)` + `UNIQUE (event_id)`), and `outbox` (`seq BIGSERIAL`, `message_id UUID`, `type`, `payload JSONB`, `occurred_at TIMESTAMPTZ`, `sent_at TIMESTAMPTZ`, plus optional `correlation_id`).
   - Keep **both** `address` (`street`, `postal_code`, `city`) and `coordinates` (`latitude`, `longitude`) required on `venue`, matching `FR-1` and `openapi.yaml`. Put queryable fields in scalar columns (`venue_manager_id`, `city`, `capacity`, `price_per_day`, `type`, `listed`, `rating_average`, `rating_stamped_at`) and whole-list fields (`images`, `equipment`, `rooms`) in `jsonb` columns (matching `PATCH` replace-whole-list semantics).
   - Store EUR amounts (`price_per_day`, `booking.amount`) as `NUMERIC(12, 2)` and compute `amount` with exact integer-cent or SQL decimal arithmetic (`days * price_per_day`).
   - Compute "today" in `Europe/Lisbon` via an injectable clock (defaulting to `Europe/Lisbon` / SQL `(CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Lisbon')::date`) so tests can deterministically verify ended vs active Bookings.
   - Apply numbered `.sql` migrations automatically on service startup guarded by a PostgreSQL advisory lock (so simultaneous replica starts never race, and `docker compose up` from a fresh clone needs zero manual steps or separate init container).

4. **Operational endpoints & `openapi.yaml` (I2).**
   - Expose `/health/live`, `/health/ready`, and `/metrics` unauthenticated on the **internal listener (`:3001`) only**.
   - Keep `openapi.yaml` strictly scoped to the 13 domain REST operations from Delivery 1; document operational endpoints in the report's Observability and Deployment sections.

5. **Secrets hygiene & standalone Docker Compose (I4 & I5).**
   - Ignore `.env` in `.gitignore` and commit `.env.example` listing every variable with non-secret local dev placeholders for PostgreSQL and RabbitMQ (no hardcoded credentials in `docker-compose.yml`).
   - Point `JWKS_URI` and `JWT_ISSUER` in `.env.example` at Group 4's live AWS API Gateway endpoint with `JWT_AUDIENCE=dcn-event-platform`, plus support an optional `JWT_PUBLIC_KEY_PEM` override (strictly RS256 verification — never a "disable auth" flag) for offline local dev/testing.
   - Multi-stage Node 24 Alpine `Dockerfile`; standalone `docker-compose.yml` starting `postgres:17-alpine`, `rabbitmq:4-management-alpine`, `places-1`, `places-2`, `nginx`, `prometheus`, `loki`, and `grafana` with named persistent volumes surviving `docker compose down` + `up`.

6. **CI pipeline & deliberate failed-gate run (I7 & I4).**
   - Add a `ci.yml` workflow under `.github/workflows/` triggered on every `push` and `pull_request`, running:
     1. `tsc --noEmit` + `@redocly/cli lint openapi.yaml`
     2. Vitest unit + real-PostgreSQL integration tests (with a `postgres:17` CI service container) enforcing `>= 50%` coverage (lines, branches, functions, statements)
     3. `docker build .`
     4. `gitleaks` over full git history (`fetch-depth: 0`)
   - Intentionally trigger a coverage/test gate failure on an early implementation PR commit, record the failed run URL for the I7 demo, and push the fix on the same PR so `main` stays green.

7. **Team task partitioning across all 5 members (I8).**
   - Partition implementation into 5 clear GitHub issues (Tracks A–E), with Track A (`#61`) landing first as the shared foundation (blocking `#62`–`#65`):
     - **Track A (`#61`, `@Alef-Keuffer`):** Core scaffold, DB schema & advisory-locked startup migrations, RS256 JWKS auth, `X-Service-Name` guard, RFC 9457 error handler, dual listeners (`:3000` public / `:3001` internal).
     - **Track B (`#62`, open for team claim):** Venue Catalogue & Availability endpoints (`submitVenue`, `getVenue`, `searchVenues` incl. N-consecutive-free-days SQL, `updateVenue`, `deleteVenue`, `unlistVenue`, `relistVenue`, `checkAvailability` + tests).
     - **Track C (`#63`, open for team claim):** Bookings, atomic Rebooking, `listVenueBookings`, `cancelBooking`, `cancelVenueBooking`, `findEventBooking`, and `refreshRatings` scheduler w/ cached fallback & 3s timeout + tests.
     - **Track D (`#64`, open for team claim):** RabbitMQ shared envelope, Transactional Outbox relay (advisory lock, publisher confirms, backoff reconnect), and idempotent `EventCancelled` consumer + DLQ + tests.
     - **Track E (`#65`, open for team claim):** Observability (`prom-client`, Prometheus config, Grafana auto-provisioned dashboard JSON, Pino + `X-Correlation-Id` + `pino-loki`, Loki), HA probes & `SIGTERM` drain, `Dockerfile`, standalone `docker-compose.yml` (2 replicas + dual-port Nginx + named volumes), `.env.example`, and CI (`ci.yml` + `gitleaks` + early failed-gate PR run).

## Since the session

- 2026-12-09, G2 (`docs/groups/2026-12-09-g2-to-g5.md`) answered `docs/groups/2026-12-09-g5-to-g2.md`. *Booking cancelled* as decision 6 of `2026-12-09-contracts-and-security.md` describes it — the shared envelope, the durable topic exchange `places`, the routing key `BookingCancelled`, and the payload with `reason` omitted when absent — matches their consumer, so Places publishes that message as specified. They ignore `cancelledBy: "events"`, the cancellations they caused themselves, and act on any other value, including `venue-manager`. That is the rule L15 already records, now confirmed against the envelope their consumer parses. Reading only `payload.eventId` from *Event cancelled* is enough; `reason` and `reservationId` stay ignored. The security change leaves their client as it is, because the internal listener still accepts `X-Service-Name: events` (ADR-0011). Their Places mock now uses our `VenueType` values, sends `cancelledBy: "venue-manager"`, and omits `reason` when none is given. That mock is theirs. `openapi.yaml` already lists those Venue types. `GLOSSARY.md` is unchanged. ADR-0009 and ADR-0011 record the confirmations.
- 2026-12-14, Track E post-merge review (`docs/grilling/2026-12-14-track-e-review.md`): CI runs the 8 PostgreSQL integration suites against isolated `@testcontainers/postgresql` (`postgres:17`) containers rather than a shared `services.postgres` CI service container; update Decision 6 / report wording accordingly in Session 3 (`#57`).

## For the report

Edits and references to apply when assembling the Delivery 2 report (Session 3):

- **Resilience section (R1 & R2):** Document both patterns, exact failure modes, justified settings (1s poll, 5s confirm timeout, 1s→30s reconnect backoff; 2 replicas, `restart: on-failure`, Nginx `proxy_next_upstream` `max_fails=1 fail_timeout=5s`, `/health/ready` degraded `200` on RabbitMQ drop, 10s `SIGTERM` drain, PostgreSQL advisory-lock leader failover, RabbitMQ competing consumers), file pointers, and live failure-injection commands; include ADR-0002's cached Rating fallback + 3s timeout as a third built-in safeguard.
- **Observability section (O1 & O2):** Document `/metrics` metric names, labels, histogram buckets, 5s scrape interval, committed Grafana dashboard JSON pointer, and O2 (Pino + `X-Correlation-Id` + `pino-loki` + Loki) with its exact operator question and live demo query.
- **Implementation & Deployment sections (I1–I8):** Document the 3-table PostgreSQL schema, `NUMERIC(12, 2)` EUR handling, `Europe/Lisbon` clock, startup advisory-locked migrations, internal-only operational endpoints, `.env.example` + `gitleaks` workflow, multi-stage `Dockerfile` + standalone `docker-compose.yml` named volumes, and CI pipeline (including pointer to both the green `main` run and the earlier failed-gate PR run).
- **References (`report/references.bib` and local `docs/books/`):**
  - Add primary online specs to `report/references.bib` (resolved by URL in `citation-check`): RFC 7519 (JWT), RFC 7517 (JWK/JWKS), PostgreSQL 18 Docs §13.3.5 (Advisory Locks), RabbitMQ Dead Letter Exchanges, Prometheus Metric Types, Grafana Loki Architecture, Nginx `ngx_http_upstream_module`, and the Compose Specification.
  - Recommended optional additions to local `docs/books/` (alongside existing Richardson 2019 & Newman 2021): Nygard *Release It!* (2nd ed., 2018) for R1/R2, Brazil *Prometheus: Up & Running* (2nd ed., 2023) or Majors et al. *Observability Engineering* (2022) for O1/O2, and Humble & Farley *Continuous Delivery* (2010) or Kim et al. *The DevOps Handbook* (2nd ed., 2021) for I7.
  - Store Delivery 2 report figures/screenshots (Grafana O1, Loki O2, CI runs) under `report/assets/` (keeping `docs/assets/` for course/spec PDFs).
- **Messaging — G2's 2026-12-09 confirmation (`docs/groups/2026-12-09-g2-to-g5.md`), with the envelope update already listed in `2026-12-09-contracts-and-security.md`:**
  - *Booking cancelled* (consumers paragraph and Table \ref{tab:booking-cancelled}): G2's consumer matches the shared envelope, the exchange `places`, the routing key `BookingCancelled`, and the payload, with `reason` omitted when absent. It ignores `cancelledBy: "events"` and acts on any other value, including `venue-manager`. Places still publishes only `events` and `venue-manager` (FR-32, L15).
  - *Event cancelled* (Table \ref{tab:event-cancelled}): G2 confirms that reading only `payload.eventId` is fine. `reason` and `reservationId` stay ignored.
  - Identity and access, and open point L10: G2 notes the RS256 and `venue-manager` change, and confirms that keeping `X-Service-Name: events` on the internal listener leaves their client as it is.
  - `openapi.yaml` needs no edit. `VenueType` is already `open-air`, `stadium`, `pavilion`, `auditorium`, `conference centre`, and `other`, which is what G2's Places mock now sends. The report does not describe their mock.
