# Grilling record: Integration, shared deployment, report and final demo (2026-12-15)

Goal: resolve issue #57 (Session 3, following `docs/grilling/2026-12-09-delivery-2-roadmap.md`). The session settles the rubric's integration items G1, G2 and G3, the report's architecture diagram (A1), evidence pointers for all 20 rubric items, the Moodle upload files (`docs/delivery-2-assignment.md`), and the 20-minute demo runbook (`docs/project-grading-rubric.md`).

Vocabulary: `GLOSSARY.md` is unchanged. No domain term changed; the stacks and hosts below are deployment, not domain.

Decisions recorded as ADRs:
- `docs/adr/0013-integration-deployment.md` (new).
- `docs/adr/0011-jwt-validation-and-venue-manager-role.md`, amended by decision 4 and its considered options and consequences.

## Peer facts verified before grilling (2026-12-15)

- **Every peer group has deployed.**
  - G1 Reviews: Render, `https://reviews-service-fhmv.onrender.com/api/v1`.
  - G2 Events: EC2 with Caddy, `https://51-21-190-127.sslip.io`.
  - G3: Ticketing at `https://ticketing.13-53-98-231.sslip.io` and Billing at `https://billing.13-53-98-231.sslip.io`, on EC2.
  - G4's AWS Gateway routes to all three (group4 `dcn_architecture/cdk.json`, PR #51). `g5Url` is still `https://g5.example.com`, and G4's README says of G5 "not deployed yet".
- **group4 `compose.integration.yaml` (PR #52)** builds all five groups from their repositories at pinned commits.
  - Places is `g5-places`, built from `8ce9ce1`, with its own `g5-db`, broker user `g5-places`, and `JWT_ISSUER=http://localhost:8080`. It sets no `REVIEWS_URL`.
  - The Gateway calls `g5-places:3000`. G2 and G3 call `g5-places:3001`.
  - No organisation-level shared deployment repository exists.
- **group4 PR #54** makes `g5-places` the only reader of the topic exchange `system.logs`, to which every group publishes warnings and errors. The PR, the commit and G4's [dcn_architecture/local-broker/README.md](https://github.com/FEUP-DevOps-26-27/group4/blob/main/dcn_architecture/local-broker/README.md) give no reason for choosing G5, and we never agreed to it. Our report's term "Log topic" (G2's `events`) may be the source.
- **G2's production client** (`places-client.ts`) calls `GET /venues`, `GET /venues/{id}`, `POST /bookings`, `GET /bookings` and `DELETE /bookings/{id}` on `PLACES_API_URL`. Those routes are on our internal listener.
  - G2 issue #68 waits on a Places URL. G2 issue #39 is their end-to-end scenario, whose step 2 books through Places.
  - G2's own demo ([scripts/demo.sh](https://github.com/FEUP-DevOps-26-27/Group-2/blob/main/scripts/demo.sh), PR #78) runs on G4's integrated Compose. A comment there keeps our internal listener unpublished, because "that listener trusts X-Service-Name".
  - G2's blocker B12 ([docs/integration/blockers.md](https://github.com/FEUP-DevOps-26-27/Group-2/blob/main/docs/integration/blockers.md)) says Places declares `events` and unprefixed `places.*` names, so G2 runs Places as `dcn_admin` at `846031b`. Since #115, Places uses `g5.` names and checks `events` passively, so B12 is out of date.
- **G3 Billing** consumes `g3.billing.BookingConfirmed`, taking `{bookingId, eventId, promoterId, lastDay, amount, replacesBookingId?}`, and `g3.billing.BookingCancelled`, taking `{bookingId}`. Both match our outbox. G3 Ticketing calls `GET {PLACES_URL}/venues/{placeId}` with `X-Service-Name: tickets`, our internal listener.
- **G1** neither calls Places nor consumes from `places`.
- **Membership (`git log`):** Sergio Miguel Cardoso Almeida has 0 commits, and Al Mahmud Sarker has 1. I8 needs every member to have commits.

## Decisions

1. **Places runs on three stacks (ADR-0013).**
   - **Production:** one AWS EC2 `t3.small` on a new Free-plan account, running `docker-compose.yml` plus `docker-compose.prod.yml`: PostgreSQL, two Places replicas, Nginx and Caddy. It has no local broker and no observability stack. It uses G4's Amazon MQ and production JWKS, and `REVIEWS_URL` points at G1's Render deployment. It is deployed by hand with `scripts/deploy.sh`, not by CI.
   - **Local:** `docker compose up` from a fresh clone.
   - **Integrated:** G4's `compose.integration.yaml`.

   The first proposal was a production deploy without noticing that G2 and G3 call our internal listener. The second was local only, with the same stack G2 demos on. The user chose the full public deploy once the internal listener's exposure had a gate (decision 2).
2. **The production internal listener sits behind an IP allowlist (ADR-0011, decision 4).** Caddy serves two HTTPS sslip.io hosts. The public host proxies to Nginx `:8080` and becomes G4's `g5Url`. The internal host proxies to Nginx `:8081` and admits only `51.21.190.127` (G2) and `13.53.98.231` (G3), answering `403` to everyone else. Places' code does not change. A shared key per caller, and G2 forwarding the Promoter's JWT, were rejected for now; ADR-0011 gives the reasons.
3. **Each rubric item runs on one stack.**
   - **Production:** the scenario (G1) and the request through G4's AWS Gateway with a production token (G2).
   - **Local:** checks 2a to 2g. I5 needs a fresh clone, R1 and R2 stop containers, and the O1 and O2 dashboards live there.
   - **Integrated:** G3, shown with `docker compose ps`.
4. **The split is documented by code.** `scripts/demo.sh` holds one table of steps. Each row names its stack (`prod`, `local` or `integrated`) and its rubric item.
   - Each step takes its URLs from its stack, and refuses to run when that stack is not up.
   - `demo.sh plan` prints the runbook from the table, in the rubric's demo order.
   - Each step asserts its expected status and body. `demo.sh rehearse` runs every step that changes nothing it can't undo.
   - The stacks are files: `docker-compose.prod.yml`, the `Caddyfile` (with its allowlist), and G4's `compose.integration.yaml`.
   - `docs/demo-runbook.md` keeps only what code cannot hold: the pre-demo checklist, timings, speakers and the Q&A ownership map. It points to `demo.sh plan` for the steps.
   - The steps, in order: `scenario`, `ops`, `openapi`, `security`, `event`, `r1`, `r2`, `traffic`, `o2`, `ci`, plus the architecture walkthrough (`diagram`, `data`, `communication`, `tokens`) and `integrated` for G3.
5. **A scheduled workflow, `demo-smoke.yml`, rehearses production daily.** It runs `demo.sh rehearse` against production every day until 2026-12-21, so a peer deployment that breaks the scenario shows up before the demo. The demo accounts' passwords are GitHub secrets.
6. **G3 uses G4's `compose.integration.yaml` as the one shared configuration.** We write no second combined Compose. We open a PR to group4 [integration/g5.yaml](https://github.com/FEUP-DevOps-26-27/group4/blob/main/integration/g5.yaml) that bumps the pinned commit to our Delivery 2 tag and sets `REVIEWS_URL`.
7. **End-to-end scenario (G1).** The Venue Manager cancels the Booking, which matches G2's `scripts/demo.sh cancel-booking`. Every call goes through G4's AWS Gateway with tokens from G4's Users service. Step 1 is G4, steps 2 and 6 are Places, steps 3 and 4 are G2 (step 4 calling Places), and step 5 is G3. The ticket that writes the script checks G2's and G3's routes and status codes against their OpenAPI files.
   1. The Venue Manager and the Promoter log in with `POST /users/login`. Their tokens carry `venue-manager` and `promoter`.
   2. The Venue Manager submits a Venue with `POST /venues`, on Places' public listener.
   3. The Promoter creates an Event at G2 (`POST /events`).
   4. The Promoter books the Venue with G2's `PUT /events/{eventId}/place`. G2 calls Places `POST /bookings` on the internal host with `X-Service-Name: events`.
   5. Places' outbox publishes `BookingConfirmed` on exchange `places`, routing key `BookingConfirmed`. G3 Billing's queue `g3.billing.BookingConfirmed` creates the venue charge.
   6. The Venue Manager cancels with `DELETE /venues/{venueId}/bookings/{bookingId}` (`cancelVenueBooking`).
   7. Places publishes `BookingCancelled` on `places`, routing key `BookingCancelled`. G2's queue `g2.event-service.booking-cancelled` makes the Event `CANCELLED`, and G3 Billing's queue `g3.billing.BookingCancelled` reacts.
   8. G2 publishes `EventCancelled` on `events`, routing key `EventCancelled`. Places' queue `g5.event-cancelled` finds no Booking for the Event and changes nothing (`handleEventCancelled` is idempotent).
   9. `GET /venues/{venueId}` shows the Venue's Rating, cached from G1's `GET /api/v1/ratings/venues` by `refreshRatings`.

   The previous ending, where the Promoter cancels the Event and Places is consumer and then producer, was dropped. The chosen ending runs one of our commands through the Gateway, reaches two groups with one event, and shows idempotency, while matching G2's demo.
8. **G1 Reviews is in scope.** `REVIEWS_URL` is set in production and in the integrated Compose. The cached Rating is the A3 demo of data that comes from another service.
9. **We decline being the `system.logs` reader (G4 PR #54).** It would be a new operation outside the frozen scope (roadmap decision 7), it needs its own storage and retention design, and no rubric item credits it. While no queue is bound, G4's broker drops the records, so declining breaks nothing for publishers. The G4 draft explains this and asks why G4 picked G5.
10. **One A1 diagram replaces `fig:collaborations`, in chapter 4b.** It shows:
    - Places' two replicas, Nginx, and PostgreSQL;
    - G4's Gateway, Users service and broker (exchanges `places` and `events`);
    - G1 Reviews, G2 Events, G3 Ticketing and G3 Billing.

    Every synchronous arrow carries its REST endpoint, and every asynchronous arrow carries its exchange and routing key. The numbered flows and the "Log topic" box go.
11. **One appendix table, "Rubric evidence".** It has one row per rubric item: item, report section, repository path or workflow run (linked at the `delivery-2` tag), and demo step (the `demo.sh` subcommand).
12. **`report.yml` builds the three Moodle files on a `delivery-*` tag and attaches them to the release.**
    - The report PDF, as today.
    - `places-code.zip`: `git archive` of the tag without `report/`, `docs/` and `.agents/`.
    - `places-openapi.zip`, holding `openapi.yaml`.
13. **A new report chapter, "Integration", in `report/4c-integration.md`.** It follows chapter 4 in `report/pandoc.yaml` and mirrors the rubric's "Integration" heading, one section per item. Deployment gets no chapter of its own, because no rubric item grades it; the stacks are a section of this one. The file is `4c` because #112 already takes `6-`, `7-` and `8-`. It holds:
    - the scenario of decision 7, as numbered calls and events;
    - G2: the Gateway and the production token;
    - G3: G4's shared Compose;
    - the three stacks and which rubric item each shows;
    - the production topology with its two hosts and the allowlist.
14. **Messages to the other groups.**
    - [Message to G4](../groups/2026-12-15-g5-to-g4.md): the `system.logs` decline, the [integration/g5.yaml](https://github.com/FEUP-DevOps-26-27/group4/blob/main/integration/g5.yaml) PR, their README's wrong link to our OpenAPI, and `g5Url` to follow.
    - [Message to G2](../groups/2026-12-15-g5-to-g2.md): the two hosts for #68, whether `51.21.190.127` is an Elastic IP, B12 fixed, and the scenario.
    - [Message to G3](../groups/2026-12-15-g5-to-g3.md): the internal host for Ticketing, whether `13.53.98.231` is an Elastic IP, and Billing's fields matching.
    - Nothing to G1.

    The URLs follow in short messages once production is up.
15. **Tickets are `ready-for-agent` and all assigned to Alef Keuffer, except creating the AWS account and handing the agent its credentials, which is `ready-for-human`** (it needs a card, phone verification and MFA; an agent provisions the instance with the AWS CLI). The user declined to split them across members. Risk: I8 requires every member to have commits, and Sergio has none while Al Mahmud has one. This record leaves that risk with the user.

## Since the session

On 2026-12-15 we sent the three messages in decision 14 as files in the WhatsApp group for all DevOps members. [G2 replied privately on WhatsApp](../groups/2026-12-15-g2-to-g5.md) to all three points. The reply confirms receipt of the internal URL, which the original file left for a follow-up.

- **Production access (decisions 1 and 2).** G2 set `PLACES_API_URL` to `https://places-internal.16-170-80-134.sslip.io` and received `200` for `GET /venues` with `X-Service-Name: events` from its EC2. Its auto-assigned address `51.21.190.127` survives a reboot but can change after a stop/start. G2 plans to avoid that and give advance notice. Keep the allowlist and recheck access before the demo (ADR-0011 and [runbook](../demo-runbook.md)). G3's address status remains open.
- **B12 (ADR-0009).** G2's local stack now builds `4cd0b9f` and connects Places as `g5-places`. This confirms that #115 removed the need for `dcn_admin`.
- **Scenario (decision 7, ADR-0013).** G2 agreed to the six steps. Keep the explicit Event publication in `scripts/demo.sh` because cancelling a draft Event's Booking only clears its Venue (#133). The production rehearsal is tracked separately in #165.

## For the report

Edits to apply in the Delivery 2 report:

- **Title page and revision history:**
  - `report/pandoc.yaml`: the date reads Delivery 2 and its date. Page 1 keeps group, members and problem (`docs/delivery-2-assignment.md`).
  - `report/0-revision-history.md` gains a `delivery-2` row.
- **Messaging and collaborations (chapter 4b, A1):** replace `fig:collaborations` and `tab:flows` with the labelled diagram of decision 10. The diagram names G2's exchange `events` rather than "Log topic".
- **New chapter "Integration", `report/4c-integration.md` (G1, G2, G3):** decisions 1 to 3, 6 and 7, citing ADR-0013.
- **Identity and access (A5):**
  - the production internal host and its allowlist (ADR-0011, decision 4);
  - the shared-key and forwarded-JWT alternatives;
  - the allowlist's threats: peer IP change, co-tenants on a peer's host, and a deploy that skips the `Caddyfile`.
- **Data management (A3):** name the cached Rating from G1 as the demo's piece of data from another service, and say how it arrives (`refreshRatings` calls `GET /api/v1/ratings/venues`).
- **New appendix "Rubric evidence" (all 20 items):** the table of decision 11.
- `openapi.yaml` needs no edit.

### Follow-up from G2 on 2026-12-15

- In `report/4c-integration.md`, “Production topology, two hosts, and IP allowlist”, replace the pending question for G2 with its successful production `GET /venues` and the auto-assigned address. Keep G3's status open pending its reply.
- In `report/8-security.md`, “Threats and mitigations”, update the peer IP change row with G2's advance notice, prompt removal of the released IP, confirmation of the replacement and repeat checks for `200` from G2 and `403` from outside the allowlist. Include the risk that a stale entry grants access to the next holder of the address.

## Implementation (for the tickets)

All `ready-for-agent` except the AWS account (decision 15), all assigned to Alef Keuffer.

- **Production deploy.**
  - Files: `docker-compose.prod.yml`, the `Caddyfile` (public host to Nginx `:8080`, internal host to `:8081` with the allowlist and `403`), `scripts/deploy.sh`, and the new variables in `.env.example` (production broker URL, issuer, JWKS, `REVIEWS_URL`, hostnames).
  - Done when G4's AWS Gateway reaches `/venues` with a production token, G2's EC2 reaches `/bookings` on the internal host, and any other source gets `403` there.
- **`scripts/demo.sh` and `docs/demo-runbook.md`** (decisions 4 and 7).
- **`demo-smoke.yml`** (decision 5).
- **Moodle files in `report.yml`** (decision 12).
- **PR to group4 [integration/g5.yaml](https://github.com/FEUP-DevOps-26-27/group4/blob/main/integration/g5.yaml)** (decision 6). It goes in after the `delivery-2` tag exists, or pins `main` and bumps later.
- **Report:** the edits listed under "For the report", plus a last ticket that runs the consistency check over the whole report.
