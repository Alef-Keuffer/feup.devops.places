---
name: delivery-2-check
description: Audit the repo, code, CI, and report against all 20 pass/fail items in the Delivery 2 grading rubric and Moodle upload requirements. Use before merging major Delivery 2 milestones, before tagging Delivery 2, or when preparing for the final demo.
---

# Delivery 2 rubric check

Report only: every file stays as it is.

## 1. Run the mechanical check script

From the repo root, run `.agents/skills/delivery-2-check/check.sh`. Record every `FAIL` or `WARN` line with its rubric item ID (`R1`-`R2`, `O1`-`O2`, `A1`-`A5`, `I1`-`I8`, `G1`-`G3`).

## 2. Read the sources of truth

Read in full:
- `docs/delivery-2-assignment.md`
- `docs/project-grading-rubric.md`
- `GLOSSARY.md`
- every ADR in `docs/adr/`
- every Delivery 2 grilling record in `docs/grilling/` (starting from `docs/grilling/2026-12-09-delivery-2-roadmap.md`)
- the report files listed in `report/pandoc.yaml` and `openapi.yaml`

Also inspect the actual implementation: source files, SQL migrations, Docker/Compose/K8s files, `.env.example`, `.gitignore`, Grafana dashboard JSON, Prometheus config, and `.github/workflows/`.

## 3. Audit all 20 pass/fail items

For every item in `docs/project-grading-rubric.md`, verify **all three evidence pillars** unless the rubric waives one:

1. **Report:** section exists, explains what was built, and justifies the choice (including concrete property-by-property comparisons against class defaults whenever a non-default tool like RabbitMQ is used).
2. **Pointer:** concrete link or path in the report to the implementation file, folder, or workflow run, and that path actually exists.
3. **Demo:** reproducible demo command/step is documented and verified against the running system.

Apply the rubric's strict rule across every item: **if the report and the running code/config disagree in any detail (endpoint path, status code, role, header, exchange/queue/routing key, metric name, resilience threshold, or CI gate), mark the item `FAIL`.**

Check each criterion explicitly:

- **Resilience (`R1`, `R2`):** Two distinct patterns protecting against two distinct failures, with justified settings, implementation pointers, and reproducible failure-injection steps.
- **Observability (`O1`, `O2`):**
  - `O1`: `/metrics` exposes request counter, error counter, and latency histogram; Prometheus scrapes it; committed Grafana dashboard JSON plots request rate, error rate, and p95 latency.
  - `O2`: Named second pattern, explicit operator question it answers, implementation pointer, and live demo step.
- **Architecture (`A1`-`A5`):**
  - `A1`: Single architecture diagram showing Places, its PostgreSQL database, Gateway, RabbitMQ broker, and peer services, with every arrow labelled with its REST endpoint or topic/exchange+routing key.
  - `A2`: Operations listed as commands and queries, decomposition pattern named, single-service boundary justified.
  - `A3`: Private database ownership, how every foreign datum (Ratings, user identity) is obtained and why, multi-service change handling (outbox/eventual consistency).
  - `A4`: Sync vs async justification per interaction; broker (RabbitMQ vs Kafka default), exchange, routing key, and consumer queue name documented and matching code.
  - `A5`: Auth flow, token validation location, roles and permitted operations per role, at least one rejected alternative, threats and mitigations; matches Group 4 Gateway and demo (two users with different roles).
- **Implementation (`I1`-`I8`):**
  - `I1`: Every operation listed in the report is actually implemented.
  - `I2`: `openapi.yaml` validates cleanly and paths, status codes, and response bodies match the running service.
  - `I3`: Missing credentials (`401`), wrong role / unauthorized (`403`), and valid request (`2xx`) match `A5`.
  - `I4`: `.env` gitignored, `.env.example` lists every required variable, zero secrets in repo or full git history (`gitleaks`).
  - `I5`: `Dockerfile` exists, single-command fresh-clone startup works with no manual steps, and named persistent volume survives `docker compose down` + `up`.
  - `I6`: Shared RabbitMQ event flow matches report exchange, routing key, envelope, and consumer queue.
  - `I7`: GitHub Actions runs on push and PR, runs tests, fails below 50% coverage, builds Docker image; latest `main` run is green and an earlier failed-gate run exists for the demo.
  - `I8`: Work tracked in assigned GitHub issues, >80% of changes to `main` via PRs, commits from every group member with clear commit messages.
- **Integration (`G1`-`G3`):**
  - `G1`: Numbered end-to-end scenario crossing Places and at least one other group's real service (no mocks).
  - `G2`: External request passes through Group 4 Gateway with Users-issued token, events flow through shared broker.
  - `G3`: Combined shared configuration (`docker-compose.yml` or Kubernetes manifests) starts Places and its integrated dependencies.

## 4. Check Moodle upload checklist (`docs/delivery-2-assignment.md`)

Verify readiness for all three Moodle uploads:
1. Report PDF with group number, all member names, and the problem identified on page 1.
2. Zip archive of all developed service code (no `.env`, `node_modules`, or secrets).
3. Zip archive of OpenAPI files (`openapi.yaml`).

## 5. Report findings

Output a compact 20-row status table (`ID | Item | Report | Pointer | Code/Demo | Status`) followed by one line per failing or missing item:

```
- `[ID]` `path:line` — <gap or report-vs-code disagreement> — Fix: <concrete action>
```

If all 20 items and the Moodle checklist pass with zero disagreements, say Delivery 2 is ready.
