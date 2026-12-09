# Coding Standards

These standards apply to all implementation code, migrations, tests, and infrastructure files in the Places service. They are checked during `/code-review` alongside the repo's ADRs (`docs/adr/`), `openapi.yaml`, and `GLOSSARY.md`.

## Domain language

- Use the canonical terms from `GLOSSARY.md` (`Venue`, `Room`, `Promoter`, `Venue Manager`, `Listed`, `Unlisted`, `Booking`, `Rebooking`, `Rating`) in types, module names, route handlers, logs, and error messages.
- Do not introduce any word listed under *Avoid* in `GLOSSARY.md` (`reservation`, `owner`, `published`, `hidden`, `archived`, `score`, `reputation`, `reschedule`, etc.).

## Stack and module boundaries (`ADR-0010`)

- Implement in strict TypeScript on Node 24 with Express 5, `pg` with plain parameterized SQL (no ORM), Zod for request/config/message validation, `amqplib` for RabbitMQ, `prom-client` for Prometheus metrics, Pino for structured logging, and Vitest for tests.
- Keep all SQL parameterized (`$1`, `$2`, …). Never interpolate variables or user input into SQL strings.
- Keep database queries encapsulated in small repository modules rather than embedding SQL directly inside Express route handlers.
- Keep numbered `.sql` migrations idempotent and startup-safe (guarded by the startup PostgreSQL advisory lock).

## REST contract and RFC 9457 (`openapi.yaml`)

- Every REST operation must strictly match `openapi.yaml`: paths, HTTP methods, query parameter validation, status codes, field names, and RFC 9457 `application/problem+json` `type` URIs.
- Omit absent optional fields rather than serializing `null` where `openapi.yaml` marks a field optional (for example, omit `rating` on a Venue when `rating_average` is `NULL`).
- Keep operational endpoints (`/health/live`, `/health/ready`, `/metrics`) on the internal listener (`:3001`) only, never on the public listener (`:3000`), and never add them to `openapi.yaml`.

## Authentication, authorization, and listener isolation (`ADR-0011`)

- Validate RS256 Bearer JWTs directly against JWKS (or `JWT_PUBLIC_KEY_PEM` in offline/test setups). Never add an auth-bypass or "disable auth" flag, and never trust `X-User-Id` or `X-User-Roles` headers.
- Parse `roles` defensively as either a comma-separated string (Group 4's token format) or an array of strings.
- Enforce `venue-manager` on `POST /venues`, and enforce **both** the `venue-manager` role AND `sub === venue.venueManagerId` on every Venue Manager mutation and Venue Bookings operation (`PATCH`, `DELETE`, `unlist`, `relist`, `GET /venues/{venueId}/bookings`, `DELETE /venues/{venueId}/bookings/{bookingId}`).
- Never expose `/bookings/*` or accept `X-Service-Name` on the public listener (`:3000`).

## Data integrity, money, and time (`ADR-0003`, `ADR-0006`, `ADR-0007`)

- Rely on PostgreSQL constraints (`btree_gist` exclusion `23P01` → `409 /problems/days-taken`, `UNIQUE (event_id)` `23505` → `409 /problems/event-already-booked`) rather than application-level check-then-insert races.
- Execute every Booking creation, Rebooking, or cancellation together with its `outbox` insert(s) inside a **single PostgreSQL transaction** so any failure rolls back completely.
- Store and compute EUR amounts using exact decimal / integer-cent arithmetic (`NUMERIC(12, 2)`), never floating-point arithmetic that can introduce rounding drift.
- Compute "today" in `Europe/Lisbon` through the injectable clock (never raw `new Date()` UTC date slicing) so non-ended vs ended Booking rules remain deterministic in production and tests.

## Messaging, resilience, and observability (`ADR-0002`, `ADR-0009`, `ADR-0012`)

- In outgoing RabbitMQ envelopes, omit absent optional fields (`reason`, `replacesBookingId`) instead of emitting `null` or `undefined`.
- In incoming `EventCancelled` validation, accept and ignore unknown extra fields (`reason`, `reservationId`) per the Robustness principle, and NACK malformed payloads without requeue (`nack(msg, false, false)`) to `places.event-cancelled.dlq`.
- Propagate `X-Correlation-Id` across HTTP responses, structured Pino logs, `outbox` rows, and AMQP message headers (`x-correlation-id`).
- Keep `/health/ready` returning `200` (`rabbitmq: "degraded"`) when PostgreSQL is reachable and RabbitMQ is down so R1 outbox buffering stays available.

## Secrets hygiene (`I4`)

- Never commit `.env` files, real credentials, private keys, or tokens.
- Never hardcode credentials in `docker-compose.yml` or source code; declare every environment variable with non-secret local placeholders in `.env.example`.
- Never log `Authorization` headers, tokens, or database/broker passwords.

## Testing

- Prefer real PostgreSQL integration tests for SQL queries (`N`-consecutive-free-days search, `btree_gist` concurrency, Rebooking rollback, advisory locks, `Europe/Lisbon` clock boundaries) and RBAC `401`/`403`/`2xx` paths.
- Sign real RS256 JWTs with an ephemeral local RSA keypair in tests rather than mocking out JWT verification.
- Keep unit + integration test coverage at or above `50%` across lines, branches, functions, and statements.
