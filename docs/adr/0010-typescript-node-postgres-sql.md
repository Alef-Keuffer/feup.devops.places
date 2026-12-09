# Implement Places in TypeScript on Node 24 with Express 5 and plain SQL

We implement the Places service in **TypeScript on Node 24**, using **Express 5** for HTTP, **`pg`** with explicit parameterized SQL and numbered SQL migration files (no ORM), **Zod** for request/config validation, **`amqplib`** for RabbitMQ, **`prom-client`** for Prometheus metrics, and **Vitest** for unit and integration tests. The service lives at the repository root (`src/`, `migrations/`, `tests/`, `Dockerfile`, `docker-compose.yml`) alongside existing `report/`, `docs/`, and `openapi.yaml`.

## Considered options

- **Python + FastAPI + SQLAlchemy/Alembic (used by Group 1).** Rejected. While concise, async AMQP consumers (`aio-pika`), background outbox polling, and Prometheus `/metrics` aggregation across multi-worker ASGI processes add operational friction, and Python diverges from the Node/TypeScript tooling used by Groups 2, 3, and 4.
- **Go (`net/http` + `pgx` + `amqp091-go`).** Rejected. Strong concurrency and small binaries, but higher onboarding friction across a five-member team in a 12-day sprint where every member must ship PRs and explain their code in the final demo Q&A.
- **Java + Spring Boot.** Rejected. Heavier Docker images, slower CI builds, and unnecessary framework boilerplate for a single small service.
- **Node 24 + TypeScript + Prisma ORM (used by Group 2).** Rejected for the database layer. Places has only three tables (`venue`, `booking`, `outbox`), and its core invariants are PostgreSQL-specific SQL already specified in Delivery 1: a `btree_gist` exclusion constraint (`docs/adr/0003-postgres-exclusion-constraint.md`), conditional `rating_stamped_at` updates (`docs/adr/0002-cached-venue-rating.md`), and advisory locking / `FOR UPDATE SKIP LOCKED` for the transactional outbox relay (`docs/adr/0006-transactional-outbox.md`). An ORM cannot express these cleanly and forces raw-SQL escape hatches anyway.
- **Node 24 + TypeScript + Express 5 + plain SQL (`pg`) (chosen).** Matches the Node/TypeScript ecosystem of Groups 2, 3, and 4 (sharing `amqplib`, `prom-client`, and OpenTelemetry idioms), reuses Node already required by `@redocly/cli` in this repo, gives fast CI runs and small Alpine containers, keeps Express 5 accessible to all teammates (with native async error handling), and lets our SQL migrations and queries match the Delivery 1 report directly.

## Consequences

- SQL migrations live as numbered `.sql` files applied automatically on service startup (or via a dedicated startup step) so `docker compose up` from a fresh clone needs zero manual steps (rubric item I5).
- All database access is encapsulated in small repository modules using parameterized queries (`$1`, `$2`, ...) to prevent SQL injection while keeping PostgreSQL error codes (`23P01` exclusion violation, `23505` unique violation) mapped directly to RFC 9457 conflict responses.
- Because the service lives at the repository root, `.gitignore` must ignore `.env`, `node_modules/`, `dist/`, and coverage outputs, and CI runs both report checks and application tests/coverage/Docker builds on every push and PR.
