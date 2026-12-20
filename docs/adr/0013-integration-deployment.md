# Places runs on three stacks: a public EC2 production, local Compose, and Group 4's integrated Compose

> **Status:** Accepted (2026-12-15). Amends [ADR-0011](./0011-jwt-validation-and-venue-manager-role.md) decision 3: the internal listener is now reachable from the internet, behind an IP allowlist. Amended by [ADR-0014](./0014-observability-runs-in-production.md) (2026-12-16) in decision 1 and its rejected option "An observability stack in production": the observability stack runs in production, behind one Caddy login.

The Delivery 2 rubric grades three integration items, and each needs something different from where Places runs (`docs/project-grading-rubric.md`, Integration):

- **G1** runs one user scenario "against the other group's real services, with no mocks".
- **G2** sends a request "through the Gateway with a token issued by the Users service", both owned by Group 4.
- **G3** starts "the integrated system (your subsystem and the ones it depends on)" from "one shared configuration".

By 2026-12-15 every peer group had deployed:

- **G1 Reviews** runs on Render (`https://reviews-service-fhmv.onrender.com`).
- **G2 Events** runs on EC2 behind Caddy at `https://51-21-190-127.sslip.io` (G2 PR #80).
- **G3 Tickets and Billing** run on EC2 at `https://ticketing.13-53-98-231.sslip.io` and `https://billing.13-53-98-231.sslip.io` (group3 PRs #80, #87).
- **G4's AWS Gateway** routes to all three (group4 `dcn_architecture/cdk.json`, PR #51). At the time of the decision, `g5Url` pointed at the placeholder `https://g5.example.com`.

At the time of the decision, G2 needed our internal URL (G2 issue #68) and G4 needed our public URL. G2 calls `GET /venues`, `GET /venues/{id}`, `POST /bookings`, `GET /bookings` and `DELETE /bookings/{id}` (G2 `services/event-service/src/adapters/clients/places-client.ts`). G3 Ticketing calls `GET /venues/{placeId}` with `X-Service-Name: tickets` (group3 `services/apps/ticketing/src/events/upstream.client.ts`). All of these go to our internal listener, `:3001` behind Nginx `:8081`. Separately, group4 merged `compose.integration.yaml`, which builds every group's service, Places included, from its own repository at a pinned commit (group4 PR #52, [integration/g5.yaml](https://github.com/FEUP-DevOps-26-27/group4/blob/main/integration/g5.yaml)). No organisation-level shared deployment repository exists.

## Decision

Places runs on three stacks. Each one is a file, and `scripts/demo.sh` names the stack each demo step runs on, so the split is documented by code that refuses to run a step on the wrong stack.

1. **Production, on one AWS EC2 `t3.small`.** This is for G1 (the scenario) and G2 (a request through G4's AWS Gateway).
   - **Account and size:** a new AWS account on the Free plan. `t3.small` (2 GB) holds the production stack and is Free-plan eligible.
   - **Stack:** `docker-compose.yml` with a `docker-compose.prod.yml` override, holding exactly PostgreSQL, two Places replicas, Nginx and Caddy. There is no local RabbitMQ and no observability stack.
   - **Broker and tokens:** Places connects to G4's Amazon MQ as `g5-places`, and validates tokens against G4's production issuer and JWKS (ADR-0011).
   - **Hosts:** Caddy terminates TLS for two sslip.io hosts. The public host proxies to Nginx `:8080` (the public listener), and its URL becomes G4's `g5Url`. The internal host proxies to Nginx `:8081` (the internal listener), and only G2's and G3's EC2 addresses may reach it. Every other source gets `403` (see the ADR-0011 amendment).
   - **`REVIEWS_URL`:** points at G1's Render deployment, so the cached Rating comes from G1's live service.
   - **Deploys:** by hand, with one documented script, `scripts/deploy.sh`. It connects over ssh, checks out the tag and runs `docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d`.
2. **Local, from a fresh clone.** `docker compose up` runs the whole subsystem with its local RabbitMQ, Prometheus, Grafana and Loki. It runs demo checks 2a to 2g:
   - I5 has to be shown from a fresh clone.
   - R1 and R2 stop and kill containers, which we can do only on a machine we hold in the demo.
   - O1 and O2 dashboards live here.
3. **Integrated: G4's `compose.integration.yaml`.** It is G3's "one shared configuration". We contribute to it rather than write a second combined Compose: a PR to group4 [integration/g5.yaml](https://github.com/FEUP-DevOps-26-27/group4/blob/main/integration/g5.yaml) bumps the pinned commit and sets `REVIEWS_URL`. In the demo, we start it and show `docker compose ps`.

The end-to-end scenario is the Venue Manager cancelling a Booking, which reaches G2 and G3 through `BookingCancelled`. G2 then publishes `EventCancelled` back, and Places handles it as an idempotent no-op. This is the same flow as G2's `scripts/demo.sh cancel-booking`, so both groups demo one flow. The record `docs/grilling/2026-12-15-integration-and-demo.md` lists the steps.

## Considered options

- **Local only: run G4's integrated Compose for G1, G2 and G3 alike.** This is what G2 demos on (G2 `scripts/demo.sh`, PR #78). It needs no cloud, depends on no peer deployment staying up, and keeps the internal listener off the internet. Rejected:
  - The Gateway and Users service it starts are local copies, while G2 names "the shared Gateway", and G4 told us to "point at the production Gateway and Amazon MQ" for the integrated demo (`docs/groups/2026-12-14-g4-to-g5.md`, item 5).
  - Without a Places URL, G4's AWS Gateway would route to every group but us, and G2's production would have no Places (G2 issue #68).
- **Local, plus a public deploy of the public listener only.** This would give G4's Gateway a `g5Url` and keep the internal listener private. Rejected: G2's and G3's production calls only the internal listener, so the scenario could not run against their real services. G1 would then depend on the local stack again.
- **Render, as G1 does.** Rejected: Render serves one port from one container and does not run Compose. Places would lose its two replicas behind Nginx (R2, ADR-0012) and its second, internal listener (ADR-0011).
- **A tunnel (Cloudflare Tunnel, ngrok) from a team laptop.** Rejected: the URL works only while that laptop is awake and online. G4's `g5Url` and G2's `PLACES_API_URL` need an address that stays up between now and the demo.
- **Continuous deployment from CI, as G3 does (group3 PR #80).** Rejected for now. It needs an ssh key or a cloud role as a CI secret, and the rubric does not grade deployment. A manual script deploys the same tag, five days before the deadline, with less to secure.
- **An observability stack in production.** Rejected: `t3.small` has 2 GB, and O1 and O2 are shown on the local stack, where we also cause the failures (ADR-0012).

## Consequences

- On 2026-12-15 [G2 confirmed](../groups/2026-12-15-g2-to-g5.md) that production `PLACES_API_URL` points to `https://places-internal.16-170-80-134.sslip.io`. Their EC2 received `200` for `GET /venues` with `X-Service-Name: events`. G2 also agreed to the six-step cancellation flow. The full production rehearsal (#165) passed separately on 2026-12-15 at 19:43 UTC, with `scripts/demo.sh scenario` at `24b5bf1` through G4's Gateway: the Event and G3's venue charge both became `CANCELLED`, and the cached Rating matched G1's.
- G2 is shown in production with a real token from G4's Users service. G1 runs against every group's live deployment, and G3 is shown with G4's shared Compose. The report states which stack each rubric item uses, and `scripts/demo.sh plan` prints the same split from the code.
- The scenario now depends on four deployments staying up: G4's AWS Gateway, G4's Amazon MQ, G2's EC2 and G3's EC2. A scheduled workflow (`demo-smoke.yml`) runs `scripts/demo.sh rehearse` against production every day until 2026-12-21, so a broken peer shows up before the demo.
- The internal listener is on the internet, and an IP allowlist is all that protects it. ADR-0011 records the risk and the upgrade path.
- Free-plan credits pay for the instance. The account's Free plan lasts six months, which outlasts the course.
- Sources:
  - The peer facts come from the peer repositories at the PRs and paths named above, read on 2026-12-15.
  - Free-plan instance types: <https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-free-tier-usage.html>.
  - Free-plan credits: <https://aws.amazon.com/blogs/aws/aws-free-tier-update-new-customers-can-get-started-and-explore-aws-with-up-to-200-in-credits>.
