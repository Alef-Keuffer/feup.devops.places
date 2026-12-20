# Final Demo Runbook

> **Source of truth for steps:** run `./scripts/demo.sh plan` to print the ordered step table, target stack (`prod`, `local`, or `integrated`), rubric item, safety flag, and what each step runs (per `docs/grilling/2026-12-15-integration-and-demo.md` decision 4, ADR-0013, and ADR-0011 decision 4). Run a single step with `./scripts/demo.sh <step>`.
>
> This runbook holds only what code cannot hold: the pre-demo checklist, the 20-minute timing budget, who speaks at each step, and the Q&A ownership map.

## Presenting from the terminal

Run `./scripts/present.sh --preview` to read the cues without contacting any services. After setup, run `./scripts/present.sh` for the short talk below. Press Enter to reveal each command and Enter again to execute it. At either prompt, type `s` and Enter to skip or `q` and Enter to finish. Inside a running step, press Enter at the extra pauses to complete cancellation or remove the broker rule.

| Command | When to use it |
|---|---|
| `./scripts/present.sh --full` | Run the graded sequence. Keep the examiner-selected calls ready. At the final prompt type `s` on the local laptop and run `./scripts/demo.sh integrated` on the second laptop. |
| `./scripts/present.sh --from r2` | Resume the short talk at replica failure. Combine with `--full` to resume the graded sequence. |
| `./scripts/present.sh -d` | Disable the typing effect. Commands still execute. Add `--preview` to read any programme offline. |

### Short talk speaker notes

1. **Concert booking.** “A promoter books a venue through Events. Places confirms the booking and Billing creates a charge. What happens if the venue manager cancels?” Point to `PENDING`, press Enter, then show both `CANCELLED` results and the empty booking list. This creates real production records. Let the step finish so it can remove the temporary venue.
2. **Broker outage.** “A firewall rule on our production host cuts only Places off Group 4's broker. The other groups keep theirs. We save the booking and its outgoing message in one database transaction.” The step waits up to 3 minutes for Places to notice the silent broker. Point to the successful booking and the pending count on production Grafana. Press Enter. “The rule is gone, the relay publishes the message after reconnection, and the pending count is back to zero.” Ctrl-C at any point also removes the rule.
3. **Replica failure.** “Watch the HTTP results while one production replica disappears. We kill it over ssh on the EC2 host, and the other replica keeps serving requests.” The script restarts the killed replica explicitly. Compare exit 137 with the graceful exit 0.
4. **Traffic.** Switch to the production Grafana Places Overview. “We sent 30 successful requests and 30 deliberate failures to the public host. Here’s the effect on request rate, error rate and p95 latency.”
5. **One request.** Open the Request trace link printed by `o2` and enter the observability login. “Which replica served this request, and where did its time go? The correlation ID finds its log line, and the trace ID its spans.”

## Pre-demo checklist

Time spent fixing setup counts against the 20-minute slot (`docs/project-grading-rubric.md`, "Final demo"). Complete every item below before the timer starts.

### 1. Production stack (`prod`) — check T-60 min

- [ ] Confirm the overnight `demo-smoke.yml` workflow run on GitHub Actions is green.
- [ ] Verify the EC2 `c7i-flex.large` host (`i-04db750d86a49cf2f`, `eu-north-1`, Elastic IP `16.170.80.134`) is running the Delivery 2 tag (deployed with `./scripts/deploy.sh ec2-user@places.16-170-80-134.sslip.io delivery-2`; SSH `ssh -i ~/.ssh/id_ed25519 ec2-user@16.170.80.134`, checkout at `~/feup.devops.places`, `.env` mode `600` on host only with `PROD_RABBITMQ_URL`, `PROD_REVIEWS_URL`, `PUBLIC_HOST`, `INTERNAL_HOST`, `OBSERVABILITY_HOST`, `OBSERVABILITY_USER`, `OBSERVABILITY_PASSWORD_HASH`, `GRAFANA_ADMIN_USER`, `GRAFANA_ADMIN_PASSWORD`).
- [ ] Confirm all nine production containers (`postgres`, `places-1`, `places-2`, `nginx`, `caddy`, `prometheus`, `loki`, `tempo`, `grafana`) are up, and the two replicas healthy.
- [ ] If a replica was recreated outside `deploy.sh` (for example `docker compose up -d places-2`), it may have a new IP that Nginx does not know: run `docker compose exec -T nginx nginx -s reload` on the host.
- [ ] Confirm `r2` can reach the host: `ssh -o BatchMode=yes ec2-user@places.16-170-80-134.sslip.io true` succeeds with your key in the ssh agent. For another user, key or path, export `DEMO_PROD_SSH` and `DEMO_PROD_DIR`.
- [ ] Confirm production endpoints and peer wiring:
  - Public host (`PUBLIC_HOST` / G4 `g5Url`): `https://places.16-170-80-134.sslip.io`.
  - Internal host (`INTERNAL_HOST` / G2 `PLACES_API_URL` & G3 `PLACES_URL`): `https://places-internal.16-170-80-134.sslip.io` (Caddy IP-allowlisted for G2 `51.21.190.127` and G3 `13.53.98.231`; `403` from all other IPs).
  - G4 AWS Gateway (`https://lo3ybtubmd.execute-api.eu-north-1.amazonaws.com`) routes `/venues` to our public host.
  - G1 Reviews (`https://reviews-service-fhmv.onrender.com/api/v1/ratings/venues`) answers `200` (warm up Render free tier before the slot).
  - Observability host (`OBSERVABILITY_HOST`): `https://observability.16-170-80-134.sslip.io` answers `401` on `/` and `/prometheus/` without the login. With it, `/` opens Grafana as a Viewer and `/prometheus/targets` shows `places-1` and `places-2` up.
  - Shared Overview: <https://observability.16-170-80-134.sslip.io/public-dashboards/2398b82aba1cd004e8066e3d955395d3> opens the Overview with live data and no login prompt, in a private window.

- [ ] Confirm G2 can still reach Places from its production EC2. Ask G2 to run the following check there and confirm `200`. From a machine outside the allowlist, the same request must return `403`.

  ```sh
  curl -sS -o /dev/null -w '%{http_code}\n' -H 'X-Service-Name: events' \
    https://places-internal.16-170-80-134.sslip.io/venues
  ```

  [G2's address is auto-assigned](groups/2026-12-15-g2-to-g5.md). Before a planned stop/start, coordinate with G2 and remove the old IP from the active Caddy allowlist before release. If it has already changed, remove the old IP immediately. Confirm the new IP with G2, update `Caddyfile`, redeploy and ensure Caddy has loaded the change. Repeat both checks.

  G3 has not confirmed whether `13.53.98.231` is an Elastic IP; Ticketing calls Places only as an optional fallback (ADR-0011). If it changes, follow the same steps with G3, and ask G3 to check `GET /venues/{venueId}` with `X-Service-Name: tickets` from its EC2 instead of the request above.

### Rolling out the observability host (ADR-0014)

Run this once, before the first deploy that includes the observability host. Caddy refuses to start without the three `OBSERVABILITY_*` variables, and the public and internal hosts go down with it, so set them first.

1. On your machine, choose the gate password. Keep it out of the repository and out of chat. It goes to graders only in the Moodle submission text (#196).
2. On the host, make its bcrypt hash:

   ```sh
   docker run --rm caddy:2.10-alpine caddy hash-password --plaintext '<password>'
   ```

3. Add these lines to `~/feup.devops.places/.env` on the host, which stays mode `600`. Keep the hash in single quotes, so Compose does not read its `$` signs as variables:

   ```sh
   OBSERVABILITY_HOST=observability.16-170-80-134.sslip.io
   OBSERVABILITY_USER=grader
   OBSERVABILITY_PASSWORD_HASH='<the hash from step 2>'
   GRAFANA_ADMIN_USER=admin
   GRAFANA_ADMIN_PASSWORD=<a strong password, not admin>
   ```

4. Check that Compose reads them: `docker compose -f docker-compose.yml -f docker-compose.prod.yml config --quiet` prints no `variable is not set` warning.
5. From your machine, deploy the release tag: `./scripts/deploy.sh ec2-user@places.16-170-80-134.sslip.io <tag>`. It runs `docker compose up -d --build --wait` and then `docker compose exec -T nginx nginx -s reload`, because Nginx resolves `places-1` and `places-2` only when it loads its config.
6. Run the observability host checks in the list above, and the public and internal host checks.

Grafana stores its admin password in its volume on first start, so changing `GRAFANA_ADMIN_PASSWORD` later has no effect. To change it afterwards, run `docker compose exec grafana grafana cli admin reset-admin-password '<new password>'` on the host.

- [ ] Check that `r1` can reach the host: `ssh ec2-user@places.16-170-80-134.sslip.io 'sudo -n iptables -S DOCKER-USER'` prints the chain with no `places-demo-r1` rule. `r1` uses that ssh target and the checkout at `~/feup.devops.places`; override them with `DEMO_PROD_SSH` and `DEMO_PROD_DIR`.

### Sharing the Overview (ADR-0014 decision 3)

Run this once, after the observability host is up. Grafana keeps shared dashboards in its volume, so run it again only if that volume is removed.

1. On the host, in `~/feup.devops.places`, make the Overview a shared dashboard. The script runs inside the Grafana container with the admin login from `.env`, and prints the public URL:

   ```sh
   docker compose -f docker-compose.yml -f docker-compose.prod.yml exec -T grafana sh -s < scripts/share-overview.sh
   ```

2. Check that it printed <https://observability.16-170-80-134.sslip.io/public-dashboards/2398b82aba1cd004e8066e3d955395d3>. The access token is fixed in `scripts/share-overview.sh`, so the URL never changes. The grader panel and the report link to this URL.
3. Open the URL in a private window. The Overview shows live data, and the browser asks for no login. `https://observability.16-170-80-134.sslip.io/` still answers `401`.

Caddy serves only the shared dashboard's page, Grafana's static assets, the shared query API (`/api/public/*`) and app plugin settings without the login. A shared dashboard runs only the queries stored on the Overview. Only `https://alef-keuffer.github.io` may frame the shared page. The rest of Grafana keeps Grafana's `X-Frame-Options: deny`.

If the script fails with Grafana's `Dashboard is already public` message, the Overview is shared under another token or paused. Open the Overview in Grafana as the admin, open **Share → Share externally**, revoke the shared dashboard, and run step 1 again.

### 2. Local stack (`local`) — start T-30 min

- [ ] Start from a fresh clone of this repository with `.env` copied from `.env.example` (never committed) and `REVIEWS_URL=https://reviews-service-fhmv.onrender.com` set.
- [ ] Run the initial `docker compose up -d --build` (the fresh-clone setup for I5 happens here, before the timer; the `compose` step only restarts the stack). Never run `docker compose down -v` on this laptop before the demo: it deletes the named volumes and every Venue prepared below.
- [ ] Prepare the G1 `Rating` precondition for `data`: submit a Venue locally, post a review for that Venue ID at G1 Reviews, and either wait up to 5 minutes (`RATINGS_REFRESH_INTERVAL_MS=300000`) for `refreshRatings` or restart `places-1` and `places-2` so the cached `Rating` populates immediately.
- [ ] Note: `r1` inserts its own demo Venue straight into production PostgreSQL, deleting it at the end, so no manual seeding is needed for it.
- [ ] If asked to run `npm test` locally on macOS with Colima, export `DOCKER_HOST="unix://${HOME}/.colima/default/docker.sock"`, `TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE=/var/run/docker.sock`, and `TESTCONTAINERS_RYUK_DISABLED=true`.

### 3. Integrated stack (`integrated`) — start T-20 min

- [ ] On the integrated laptop, locate the [Group 4 checkout](https://github.com/FEUP-DevOps-26-27/group4) used for startup. Run `docker compose ls -a` and look for the directory containing `compose.integration.yaml` in the `dcn-integration` row. The default is `../group4` beside the Places checkout. For another location, export `DEMO_GROUP4_DIR` as its absolute path.
- [ ] Check that Group 4's `dcn_architecture/.env` is filled in and [integration/g5.yaml](https://github.com/FEUP-DevOps-26-27/group4/blob/main/integration/g5.yaml) has our Delivery 2 pin and `REVIEWS_URL` (#168). Use a second laptop to avoid port collisions. If the Gateway port changes, export both `GATEWAY_PORT` and the matching `DEMO_INTEGRATED_URL`.
- [ ] From Places, run both commands in the same shell with the same Docker context and exported variables. Startup uses the default profiles. For extra profiles, export `COMPOSE_PROFILES` before both commands.

  ```bash
  (cd "${DEMO_GROUP4_DIR:-../group4}" && docker compose -p dcn-integration -f compose.integration.yaml up -d --build)
  ./scripts/demo.sh integrated
  ```

- [ ] Check for `PASS integrated`. The step compares `config --services` with `ps -a`, then checks that the Gateway answers. Only `broker-init`, `g1-migrate`, `g2-event-migrate` and `g2-promoter-migrate` may exit with code 0. For a missing or stopped service, inspect startup output and the named service's logs in the same project.

### 4. Dashboards and browser tabs — open T-15 min

- [ ] **Production Grafana Places Overview:** `https://observability.16-170-80-134.sslip.io/d/places-overview`, logged in through the observability gate (O1 panels for `traffic`, R1 for `r1` and R2 for `r2`). `o2` prints its own Request trace link on the same host.
- [ ] **Prometheus:** `https://observability.16-170-80-134.sslip.io/prometheus/` (optional scrape backup for O1).
- [ ] **RabbitMQ Management UI:** `http://localhost:15672` (optional broker view for `places`, `events`, and `g5.event-cancelled`).
- [ ] **OpenAPI / Swagger UI:** `http://localhost:8080/docs` and `openapi.yaml` open in the editor (for I2).
- [ ] **Delivery 2 Report PDF:** open at the A1 architecture diagram (for `diagram`).
- [ ] **GitHub repository:** Issues and Merged PRs tabs ready (for `ci`). `ci` prints the links to the two CI runs it opens: the green run for the latest commit on `main`, and failed-gate [run 49141166944](https://github.com/Alef-Keuffer/feup.devops.places/actions/runs/49141166944). If the latest commit on `main` has no finished green run, wait for it or fix `main` before the demo. Run `git fetch origin` in a full clone (not shallow): `ci` then runs `scripts/pm-evidence.sh` at that commit for I8 and fails if the clone lacks it.

### 5. Accounts, tokens, and CLI tools — verify T-15 min

- [ ] On macOS, run `./scripts/demo.sh setup` once per clone or when the passwords change. Enter the Venue Manager account first, then the Promoter. The script saves emails in local Git configuration and passwords in the login Keychain under `feup.devops.places.demo`. Run `./scripts/demo.sh tokens` with the local stack up to check both roles.
- [ ] Start `./scripts/present.sh` directly. Steps that require authentication log in as needed. The Promoter supplies the wrong-role token for the local security check. Tokens are never saved to disk.
- [ ] For CI, other platforms or explicit overrides, use the following environment variables. Saved credentials apply only to the default Group 4 Gateway. Supply explicit tokens when pointing the local public listener elsewhere.
  - Production and login (`scenario`, `tokens`): `DEMO_VENUE_MANAGER_EMAIL`, `DEMO_VENUE_MANAGER_PASSWORD`, `DEMO_PROMOTER_EMAIL`, `DEMO_PROMOTER_PASSWORD` (and optional `DEMO_RATED_VENUE_ID`).
  - API and RBAC, local (`ops`, `compose`, `security`, `event`) and production (`r2`, `traffic`, `o2`, on Places' public host): `DEMO_VENUE_MANAGER_TOKEN` (role `venue-manager`) and `DEMO_WRONG_ROLE_TOKEN` (role without `venue-manager`, e.g. G4 `client`).
  - Local RabbitMQ (`event`, `communication`): `DEMO_LOCAL_RABBITMQ_URL` (default `http://localhost:15672`), `DEMO_RABBITMQ_USER`, `DEMO_RABBITMQ_PASSWORD` (default `places`).
- [ ] Confirm required CLI tools are installed and ready: `docker` (Compose v2.24+), `curl`, `node` (>=24), `jq`, `gh` (`gh auth status`), and `gitleaks`.

### 6. Rehearsal check — run T-10 min

- [ ] Run `./scripts/demo.sh rehearse prod` to verify production and live peer services (`scenario` cleans up its temporary Venue automatically).
- [ ] Run `./scripts/demo.sh rehearse local` to verify local stack liveness, OpenAPI checks, and CI/secret-scan access.
- [ ] Or run `./scripts/demo.sh rehearse` across all safe steps once stacks are up.

---

## Figure 3 walkthrough (A1)

Open Figure 3 in the report PDF on both laptops. Keep it visible beside each terminal. Run the commands from the Places checkout on the indicated laptop. In each output, point to the named rows under `Figure 3` after the full Compose listing.

1. **13:00, local laptop** — Run `./scripts/demo.sh diagram`. Trace the two paths from Nginx through the replicas to their shared database. Show `PASS diagram`. Continue with `data`, `communication` and `tokens` here.
2. **14:45, integrated laptop** — Run `./scripts/demo.sh integrated` in the startup shell. Start at the Gateway, then point to the peers and broker. Show `PASS integrated` for both A1 and G3. The local laptop needs no Group 4 checkout.

| Figure 3 | Stack | Live evidence |
|---|---|---|
| Nginx, Places and PostgreSQL | Local | `nginx`, `places-1`, `places-2` and `postgres` running. The shared stack has only one replica. |
| Gateway and Users (G4) | Integrated | `gateway` and `users` running. The step also checks that the Gateway answers HTTP. |
| Broker (G4) | Integrated | `broker` running. `events` and `places` are durable topic exchanges on that RabbitMQ broker. |
| Reviews (G1) | Integrated | `g1-reviews` running |
| Events (G2) | Integrated | `g2-event-api` and `g2-event-worker` running |
| Tickets and Billing (G3) | Integrated | `g3-ticketing` and `g3-billing` running |
| Places (G5) | Integrated | `g5-places` running alongside the peers for G3 |

The Promoter and Venue Manager are people. The local `rabbitmq` supports local exercises. Use the shared `broker` row for G4.

**Rehearsal.** Run both steps with the figure open before presenting. If Tickets never started, point to `g3-ticketing (not started)` and `FAIL integrated`. If the service is absent from the configuration itself, the script lists it under `Figure 3 missing from Compose config`. Check the checkout and profiles, repeat the integrated startup above and rerun the step. To rehearse the missing-container case without disrupting peers, run `npx vitest run tests/demo.test.ts -t 'never existed'` from Places.

## Timings and speakers (20:00 total)

Budget from `docs/project-grading-rubric.md`: **5:00 Scenario** (`00:00–05:00`), **10:00 Checks** (`05:00–15:00`), **5:00 Questions** (`15:00–20:00`). Run `./scripts/demo.sh plan` for each step's stack, rubric item, and execution details.

### Part 1 — Scenario (5:00)

| Step | Duration | Window | Speaker | Presenter cue |
|---|---:|---|---|---|
| `scenario` | 5:00 | 00:00–05:00 | Alef Keuffer | Terminal (`prod`); narrate cross-group flow and leave brief buffer for live peer latency. For I6, point to the line with the Booking, Event and Venue ids, then to the same ids in the Event and charge `CANCELLED` lines |

### Part 2 — Checks (10:00)

| Step | Duration | Window | Speaker | Presenter cue |
|---|---:|---|---|---|
| `health` | 0:15 | 05:00–05:15 | Alef Keuffer | Terminal (`local`); quick switch from `prod` to `local` |
| `ops` | 0:45 | 05:15–06:00 | Daniella De Leon | Terminal (`local`); ready to run any 3 operations the graders pick |
| `compose` | 0:45 | 06:00–06:45 | Afonso da Cruz Pimenta | Terminal (`local`); mention fresh clone was built pre-demo, then point to the same Venue id in the two `GET` lines, before and after the restart |
| `openapi` | 0:30 | 06:45–07:15 | Daniella De Leon | Terminal + `openapi.yaml` / Swagger UI tab |
| `security` | 0:30 | 07:15–07:45 | Alef Keuffer | Terminal (`local`); highlight `401`, `403`, `201` |
| `event` | 0:30 | 07:45–08:15 | Alef Keuffer | Terminal (`local`) + RabbitMQ UI optional; say it is supplementary I6 evidence that plays G2 locally, after `scenario` showed the real peers |
| `r1` | 1:15 | 08:15–09:30 | Alef Keuffer | Terminal (`prod`) + production Grafana Overview, R1 panels; up to 3 min may pass before Places notices the broker is gone |
| `r2` | 1:15 | 09:30–10:45 | Afonso da Cruz Pimenta | Terminal (`prod`, ssh to the EC2 host); wait for `places-1` healthcheck |
| `traffic` | 0:45 | 10:45–11:30 | Afonso da Cruz Pimenta | Switch to production Grafana Overview dashboard panels |
| `o2` | 0:45 | 11:30–12:15 | Afonso da Cruz Pimenta | Open the printed Request trace link (`var-correlation_id`, `var-trace_id`) |
| `ci` | 0:45 | 12:15–13:00 | Afonso da Cruz Pimenta | Terminal; open the two printed run links: the green run for the latest commit on `main`, then run 49141166944, whose test job failed on an assertion while lint, Docker and `gitleaks` passed; then the Issues / PRs tabs and the `scripts/pm-evidence.sh` output: the share of changes through PRs, commits per member, issue assignments |
| `diagram` | 0:30 | 13:00–13:30 | Alef Keuffer | Figure 3 beside local terminal, show G5 |
| `data` | 0:30 | 13:30–14:00 | Alef Keuffer | Terminal (`local`); point to G1 `Rating` match |
| `communication` | 0:30 | 14:00–14:30 | Alef Keuffer | Terminal (`local`) |
| `tokens` | 0:15 | 14:30–14:45 | Alef Keuffer | Terminal (`local`) |
| `integrated` | 0:15 | 14:45–15:00 | Alef Keuffer | Figure 3 beside integrated terminal, finish A1 and show G3 |

### Part 3 — Questions (5:00)

- **Questions (Q&A):** `5:00` (`15:00–20:00`) — routed to individual members using the Q&A ownership map below.

> Speaker assignments above reflect primary repository authorship; confirm any hand-offs with the team before the demo.

---

## Q&A ownership map

| System area | Rubric items | Primary speaker | Backup / co-presenter |
|---|---|---|---|
| Architecture, domain model & service boundaries (`GLOSSARY.md`, ADRs) | A1, A2 | Alef Keuffer | Daniella De Leon |
| Venues CRUD, lifecycle (`Listed`/`Unlisted`, `deleteVenue`), search & availability | I1, I2, A2 | Daniella De Leon | Al Mahmud Sarker *(team to confirm)* |
| OpenAPI contract (`openapi.yaml`), Zod validation & RFC 9457 errors | I2 | Daniella De Leon | Afonso da Cruz Pimenta |
| Bookings, Rebooking, PostgreSQL `btree_gist` exclusion constraint & Lisbon clock | A3, I1 | Alef Keuffer | *(TBD — team to fill)* |
| Cached Venue `Rating` & G1 Reviews polling (`refreshRatings`, ADR-0002) | A3 | Alef Keuffer | *(TBD — team to fill)* |
| Transactional outbox, RabbitMQ messaging & idempotent `EventCancelled` consumer | A4, I6, R1 | Alef Keuffer | *(TBD — team to fill)* |
| Authentication, RS256 JWKS JWT validation, listener split & Caddy IP allowlist (ADR-0011) | A5, I3, I4 | Alef Keuffer | *(TBD — team to fill)* |
| Multi-stage Dockerfile, HA Compose, Nginx load balancing & graceful shutdown (ADR-0012) | I5, R2 | Afonso da Cruz Pimenta | Alef Keuffer |
| Observability: Prometheus `/metrics`, Grafana dashboard, Pino + Loki & Tempo tracing | O1, O2 | Afonso da Cruz Pimenta | Sergio Miguel Cardoso Almeida *(team to confirm)* |
| GitHub Actions CI, coverage gate, `gitleaks` & project management | I4, I7, I8 | Afonso da Cruz Pimenta | Alef Keuffer |
| Production EC2 + Caddy deploy, G4 AWS Gateway & `compose.integration.yaml` (ADR-0013) | G1, G2, G3 | Alef Keuffer | Afonso da Cruz Pimenta |
