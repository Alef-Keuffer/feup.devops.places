# Grilling record: Delivery 2 roadmap and foundations (2026-12-09)

Goal: plan Delivery 2 (deadline 2026-12-21) and the 20-point final demo against `docs/delivery-2-assignment.md` and `docs/project-grading-rubric.md`, grounded in the live state of this repo and the four peer repositories (`Group-1`, `Group-2`, `group3`, `group4` under `FEUP-DevOps-26-27`).

Vocabulary: see `GLOSSARY.md`, unchanged in Session 0 (note: reopening `docs/adr/0008-places-takes-only-the-user-id.md` in Session 1 may refine `Venue Manager` if the `venue-manager` role gates Venue submission).

Decisions recorded as ADRs:
- `docs/adr/0009-rabbitmq-shared-broker.md`
- `docs/adr/0010-typescript-node-postgres-sql.md`

## Baseline facts discovered from peer repos (2026-12-09)

- **Group 4 (`FEUP-DevOps-26-27/group4` — Users, Gateway, Broker):** Implemented on AWS CDK (API Gateway HTTP API, Users Lambda + RDS PostgreSQL, Amazon MQ RabbitMQ 3.13, React SPA; no Dockerfiles/Compose/CI). Gateway validates RS256 JWTs (`aud: "dcn-event-platform"`), forwards `X-User-Id` and `X-User-Roles` (comma-separated lowercase: `client`, `promoter`, `venue-manager`, `admin`), strips `X-Service-Name`, routes `/venues` and `/venues/{proxy+}` (JWT-protected) to `g5Url`, and blocks `/bookings/*` externally.
- **Group 2 (`FEUP-DevOps-26-27/Group-2` — Promoters and Events):** Node 24, TypeScript, Express, Prisma, PostgreSQL 17, RabbitMQ (`amqplib`), Prometheus/Grafana/Tempo/Loki, GitHub Actions CI. Business routes are still in open PRs, but `places-client.ts` and the `BookingCancelled` consumer already exist with concrete contract mismatches against Delivery 1:
  - Consumer expects a wrapped envelope `{ messageId, type, occurredAt, schemaVersion: 1, payload: { ... } }` and NACKs invalid shapes to DLQ.
  - HTTP client expects `venueId`/`bookingId` instead of `id` on `/venues` and `/bookings`, and `POST /bookings` omits `promoterId` (which Billing in Group 3 requires).
- **Group 3 (`FEUP-DevOps-26-27/group3` — Tickets and Billing):** NestJS / TypeScript infrastructure scaffold in open PRs (PostgreSQL, RabbitMQ, Prometheus, Grafana, CI), no business logic yet; Delivery 1 doc expects `endDate` instead of `lastDay` in `BookingConfirmed`.
- **Group 1 (`FEUP-DevOps-26-27/Group-1` — Reviews):** Python / FastAPI skeleton on Neon PostgreSQL; `GET /api/v1/ratings/venues` exists as a 501 stub; no Docker/CI/broker yet; expects `X-User-Role` (singular), mismatching Group 4's `X-User-Roles`.
- **No shared org-level deployment repo exists** under `FEUP-DevOps-26-27`.

## Decisions

1. **Split planning into 4 focused grilling sessions.**
   - **Session 0 (this record):** Roadmap, tech stack, tooling, team workflow, scope freeze, and high-level pivots.
   - **Session 1 — Cross-Group Contracts & Security:** Reopen `docs/adr/0008-places-takes-only-the-user-id.md`, settle token/header validation and `venue-manager` role enforcement against Group 4, reconcile payload/field mismatches with Groups 2, 3, and 1, and draft outbound messages to those groups.
   - **Session 2 — Implementation, Resilience, Observability & CI:** DB schema/migrations and outbox locking, 2+ resilience patterns with live failure-injection demos, Prometheus/Grafana + 2nd observability pattern, ≥50% coverage CI + failed-gate run, secrets management, and Dockerfile/Compose.
   - **Session 3 — Integration, Shared Deployment, Report & Final Demo:** Real end-to-end scenario and partner group(s), combined `docker-compose.yml` / AWS wiring for shared infrastructure and integrated deployment, Delivery 2 report plan, and 20-minute demo runbook.
2. **Convert assignment and rubric PDFs to Markdown and add a rubric skill.** Keep the source PDFs in `docs/assets/delivery-2-assignment.pdf` and `docs/assets/project-grading-rubric.pdf`, maintain faithful Markdown transcriptions in `docs/delivery-2-assignment.md` and `docs/project-grading-rubric.md`, keep `.agents/skills/consistency-check/SKILL.md` focused on report/glossary/ADR consistency (updated for Delivery 2), and add `.agents/skills/delivery-2-check/SKILL.md` (symlinked in `.claude/skills/`) to audit all 20 pass/fail rubric items (Report + Pointer + Demo + mechanical checks).
3. **Implement Places in TypeScript on Node 24 at the repo root.** Express 5, plain parameterized SQL via `pg` + numbered SQL migrations (no ORM), Zod, `amqplib`, `prom-client`, and Vitest, living at the repository root (`src/`, `migrations/`, `tests/`, `Dockerfile`, `docker-compose.yml`). See `docs/adr/0010-typescript-node-postgres-sql.md`.
4. **Formally commit to RabbitMQ as the shared message broker.** All peer groups building messaging (G2, G3, G4) converged on RabbitMQ with durable topic exchanges and routing key = message type. Justified against class-default Kafka in `docs/adr/0009-rabbitmq-shared-broker.md`.
5. **Reopen `docs/adr/0008-places-takes-only-the-user-id.md` in Session 1.** The grading rubric requires demonstrating two users with different roles (`A5`) and a `403` for a user without the required role (`I3`), and Group 4's live Gateway now provides `venue-manager` in `X-User-Roles` (never empty, as every user carries `client`). Exact role/token rules will be settled in Session 1.
6. **Plan for all 5 team members with PR-first workflow and `gitleaks` from day one.** Confirm Al Mahmud Sarker's GitHub handle and ensure all 5 members listed in `report/pandoc.yaml` have collaborator access on `Alef-Keuffer/feup.devops.places` (mirrored to `FEUP-DevOps-26-27/feup.devops.places`). Partition the Delivery 2 backlog into assignable per-member issue/PR slices so every member commits via PR (>80% PR-merged gate, `I8`) and owns a piece for the 5-minute demo Q&A. Scan git history with `gitleaks` (`I4`) continuously.
7. **Freeze functional scope to the 15 Delivery 1 operations.** Implement the 13 REST endpoints in `openapi.yaml` plus `handleEventCancelled` and `refreshRatings`, adding only operational endpoints (`/health`, `/metrics`). Keep Delivery 1 out-of-scope items (including L1 blocking days outside Bookings, Venue approval, refunds, and Venue Manager payouts) out of scope for Delivery 2; the rubric grades pass/fail compliance on the reported operations rather than feature count.
