# Grilling record: Cross-group contracts & security (2026-12-09)

Goal: resolve issue #55 (Session 1 following `docs/grilling/2026-12-09-delivery-2-roadmap.md`): reconcile all cross-group REST and messaging contracts against the four peer repositories, supersede `docs/adr/0008-places-takes-only-the-user-id.md` so security satisfies Group 4's live Gateway and rubric items **A5** and **I3**, update `GLOSSARY.md` and `openapi.yaml`, and draft outbound messages to Groups 1–4.

Vocabulary: `GLOSSARY.md` updated (`Venue Manager` now reflects authorization to submit Venues and per-Venue ownership of its Rooms and Bookings).
Decisions recorded as ADRs: `docs/adr/0011-jwt-validation-and-venue-manager-role.md` (supersedes `docs/adr/0008-places-takes-only-the-user-id.md`, numbered `0011` to avoid colliding with PR #58's ADRs `0009` and `0010`).

## Peer repository facts verified before grilling (2026-12-09)

- **Group 4 (`FEUP-DevOps-26-27/group4`):** Live AWS CDK HTTP API (`dcn-stack.ts`) + Users Lambda (`users-service/src/app.js`) + RDS PostgreSQL 16 + publicly accessible Amazon MQ RabbitMQ 3.13 (AMQPS).
  - RS256 JWTs (`aud: "dcn-event-platform"`, `iss: apiEndpoint`, `exp: 1h`, `sub`: immutable UUID primary key `user_id`, `roles`: comma-separated string of `client | promoter | venue-manager | admin`). Public JWKS at `/.well-known/jwks.json`. New users register with `['client']`; an `admin` assigns roles via `PATCH /users/:id/roles`.
  - Gateway routes `ANY /venues` and `ANY /venues/{proxy+}` (JWT-protected) to a public `g5Url` (no VPC Link), overwrites `X-User-Id` and `X-User-Roles`, strips `X-Service-Name`, preserves `Authorization: Bearer <jwt>`, and does not route `/bookings/*` or `/internal/*`.
- **Group 2 (`FEUP-DevOps-26-27/Group-2`):**
  - **HTTP client (`places-client.ts`) is already aligned with our `openapi.yaml`:** expects `id` and `address.city`, sends `promoterId` on `POST /bookings`, calls `GET /bookings?eventId=`, handles `409 /problems/booking-ended` on `DELETE /bookings/{bookingId}`, and sends `X-Service-Name: events`. (Minor note: `mocks/src/places.ts` uses `type: "THEATRE" | "ARENA" | "CLUB"`, while `places-client.ts` ignores `type`.)
  - **Messaging envelope is the remaining mismatch:** `packages/contracts/src/header.ts` and `booking-cancelled-consumer.ts` strictly require `{ messageId, type, occurredAt, schemaVersion: 1, payload: { ... } }` (with `occurredAt` fixed from `occuredAt`, `reason: z.string().optional()` omitted when absent) and NACK invalid shapes straight to DLQ (`event-service.booking-cancelled.dlq`). Group 2 publishes `EventCancelled` in the same envelope (`payload: { eventId, reason, reservationId }`) on durable topic exchange `events` with routing key `EventCancelled`.
- **Group 3 (`FEUP-DevOps-26-27/group3`):** NestJS infrastructure scaffold in PR #2; no Billing/Ticketing domain code merged yet. Verbally confirmed with Group 3 on 2026-12-09 that they are already using `lastDay` (not `endDate`). Delivery 1 spec already uses `GET /venues/{venueId}` with `X-Service-Name: tickets` and `replacesBookingId`.
- **Group 1 (`FEUP-DevOps-26-27/Group-1`):** FastAPI skeleton on Neon PostgreSQL with `GET /api/v1/ratings/venues` as a `501` stub whose Pydantic schema (`VenueRatingSummary`) already matches camelCase `{ venueId, average, count, stampedAt }`. No Docker, CI, or broker yet.

## Decisions

1. **Supersede ADR-0008 with `venue-manager` role enforcement (`ADR-0011`).** `POST /venues` (`submitVenue`) requires the `venue-manager` role. All six Venue Manager operations (`PATCH /venues/{venueId}`, `DELETE /venues/{venueId}`, `POST /venues/{venueId}/unlist`, `POST /venues/{venueId}/relist`, `GET /venues/{venueId}/bookings`, `DELETE /venues/{venueId}/bookings/{bookingId}`) require **both** the `venue-manager` role and ownership (`sub === venue.venueManagerId`). Read endpoints (`GET /venues`, `GET /venues/{venueId}`, `GET /venues/{venueId}/availability`) accept any authenticated role (`client`, `promoter`, `venue-manager`, `admin`).
2. **Validate RS256 JWTs at both Gateway and Places (`ADR-0011`).** Places validates `Authorization: Bearer <jwt>` against Group 4's public JWKS (`/.well-known/jwks.json`), checking signature, `iss`, `aud: "dcn-event-platform"`, and `exp`, reads `sub` and `roles` (comma-separated string, or defensively string array) from the verified token, and ignores untrusted `X-User-Id` and `X-User-Roles` headers. This mitigates Gateway-bypass header spoofing over a public `g5Url` and satisfies Richardson's Access Token pattern.
3. **Keep `GET /venues` JWT-protected.** Matches Delivery 1 (`searchVenues` requires auth) and Group 4's live CDK routes with zero Gateway changes needed, and supports **I3** and **G2** without harming any rubric item.
4. **Treat `admin` as read-only in Places.** `admin` is a Group 4 Users-service role (for role management); it grants no special privileges in Places unless the user also holds `venue-manager` (and owns the Venue).
5. **Isolate public and internal listeners to protect `X-Service-Name` and `/bookings/*` (`ADR-0011`).** The public/Gateway-facing ingress (`g5Url`) exposes only `/venues` and `/venues/*` and accepts only RS256 Bearer JWTs (rejecting `X-Service-Name`, returning `404` on `/bookings/*`). The internal listener on the private Docker Compose network serves `/venues*` and `/bookings*` and accepts `X-Service-Name: events | tickets` (plus Bearer JWTs for local/integration testing). Zero breaking changes for Group 2 or Group 3; an optional `INTERNAL_SERVICE_KEY` (or mTLS) is documented as the cross-network upgrade path.
6. **Adopt the shared RabbitMQ envelope across G2, G3, and G5.**
   - Outgoing messages (`BookingConfirmed`, `BookingCancelled` on durable topic exchange `places`, routing key = `type`):
     ```json
     {
       "messageId": "<uuid-v4 generated once in the outbox row>",
       "type": "BookingConfirmed | BookingCancelled",
       "occurredAt": "<RFC 3339 UTC timestamp>",
       "schemaVersion": 1,
       "payload": { }
     }
     ```
   - `BookingConfirmed.payload`: `{ bookingId, eventId, promoterId, venueId, venueManagerId, firstDay, lastDay, amount }` plus optional `replacesBookingId` (omitted when not a Rebooking).
   - `BookingCancelled.payload`: `{ bookingId, eventId, promoterId, venueId, cancelledBy }` plus optional `reason` (omitted, never `null`, when none was given).
   - AMQP message properties: `persistent: true`, `contentType: "application/json"`, `messageId`, `type`.
   - Incoming `EventCancelled` (durable topic exchange `events`, routing key `EventCancelled`, durable queue `places.event-cancelled` + DLQ `places.event-cancelled.dlq`): strictly validate envelope (`messageId`, `type === "EventCancelled"`, `occurredAt`, `schemaVersion >= 1`, `payload.eventId`), ignore unknown extra fields (`reason`, `reservationId`) per Robustness principle, NACK without requeue to DLQ on invalid JSON/schema, and keep `handleEventCancelled` idempotent via its atomic `DELETE` (logging `messageId`; no `processed_messages` table needed).
7. **Keep `firstDay` and `lastDay` in `BookingConfirmed.payload`.** Confirmed verbally with Group 3 that they are already using `lastDay`; no `endDate` alias needed.
8. **Treat Group 1 (`Reviews`) as an optional, gracefully degraded dependency.** Confirm `GET /api/v1/ratings/venues` (`[{ venueId, average, count, stampedAt }]`, RFC 9110 `Date` header, `X-Service-Name: places` without user JWT) and ask for their timeline, while keeping Delivery 2 integration points (G1/G2/G3) independent of Group 1 being live.
9. **Updated contracts and outbound drafts.** Updated `GLOSSARY.md` and `openapi.yaml` (Redocly lint passing), recorded `ADR-0011` and superseded `ADR-0008`, and drafted outbound messages for Groups 1–4. They were sent the same day (see Since the session).

## Since the session

- 2026-12-09, the four messages went out as files over WhatsApp: `docs/groups/2026-12-09-g5-to-g1.md`, `docs/groups/2026-12-09-g5-to-g2.md`, `docs/groups/2026-12-09-g5-to-g3.md`, and `docs/groups/2026-12-09-g5-to-g4.md`. They went out before the report changed, which `docs/groups/drafts/README.md` allows because this record lists those edits under "For the report".
- 2026-12-09, G1 (`docs/groups/2026-12-09-g1-to-g5.md`) answered question 1 of `docs/groups/2026-12-09-g5-to-g1.md`, over WhatsApp. `GET /api/v1/ratings/venues` is a read, so Places may call it directly with no user token, and `X-Service-Name: places` is enough. G1 treats that header as informational and does not authenticate on it. Places still sends the header; that acceptance is not a check, unlike the way Places authorizes `events` and `tickets` (ADR-0011). G1 keeps uvicorn's default `Date` and will not strip it, so the clearing rule in ADR-0002 stands on their confirmation as well as RFC 9110. Question 2, when the endpoint and a Docker/Compose setup or hosted URL will be live, stays open, and Reviews stays an optional dependency (decision 8). `GLOSSARY.md` is unchanged. ADR-0002's consequences now record both confirmations.

- 2026-12-14, G4 (`docs/groups/2026-12-14-g4-to-g5.md`) answered all five questions of `docs/groups/2026-12-09-g5-to-g4.md`, pasted into the session. The broker password came in the same message; the saved copy redacts it, and it lives only in local `.env` files and deployment secrets.
  1. **Gateway and JWKS.** The live Gateway is `https://lo3ybtubmd.execute-api.eu-north-1.amazonaws.com`, keys at `/.well-known/jwks.json`. `JWT_ISSUER` is that URL exactly, with no trailing slash, which is what `.env.example` already holds. `aud` is `dcn-event-platform`. The Gateway forwards `Authorization` unchanged. It removes `X-User-*` and `X-Service-Name`, so it does not overwrite `X-User-Id` and `X-User-Roles` as ADR-0011 said. Places ignores those headers either way, so nothing in Places changes. Every `/venues` and `/venues/*` route requires a token, and `/bookings/*` returns `404`.
  2. **`g5Url`.** We send G4 the base URL of the public listener in a message: HTTPS, no trailing path. G4 edits their `cdk.json` and deploys. Their side is otherwise ready.
  3. **Broker.** Amazon MQ is running at `amqps://g5-places:<password>@b-e2ead202-25e3-4217-8edd-0726e521dd5e.mq.eu-north-1.on.aws:5671`. Our user is `g5-places`. Our queues must start with `g5.`, and we publish on the exchange `places`. Places declares `places.event-cancelled` and `places.event-cancelled.dlq` (`src/messaging/rabbitmq.ts`), which do not match that prefix, so they must be renamed, for example to `g5.event-cancelled` and `g5.event-cancelled.dlq`. G4 did not say whether `g5-places` may declare the dead-letter exchange `places.dlx`.
  4. **Demo users.** We register both accounts with `POST /users/register`, or in G4's frontend at `https://d1ttfjw3d5itsj.cloudfront.net/`, and send G4 the emails. G4 grants `venue-manager`, because only an `admin` may call `PATCH /users/:id/roles`. The user then logs in again so the token carries the new role.
  5. **Running together.** G4's repository starts the Gateway, Users and RabbitMQ locally with `docker compose up -d --build`, configured as in production, with the Gateway on `localhost:8080`, so `JWT_ISSUER=http://localhost:8080` locally. The integrated demo points at the production Gateway and Amazon MQ.

  G4 also pointed to their integration guide (`https://claude.ai/artifact/FoFrFPqUuTD89LmQePPo6h#expects`), which is not saved here. `GLOSSARY.md` is unchanged. ADR-0009 and ADR-0011 record the confirmations.

- 2026-12-14, a probe against G4's Amazon MQ as `g5-places`, using only exclusive auto-delete queues, settled the broker question. Declaring any `places.*` queue, the exchange `places.dlx`, or the exchange `events` is refused with `403 ACCESS_REFUSED`. Declaring `g5.*` queues, binding them to `events`, asserting `places`, and asserting `g5.dlx` (which already exists) all succeed. So Places renames its queues to `g5.event-cancelled` and `g5.event-cancelled.dlq` and its dead-letter exchange to `g5.dlx`. It also checks `events` passively instead of declaring it, because G2 owns that exchange. A fresh local `docker compose up` must then create `events` some other way. Issue #115 makes the change.
## For the report

Edits to apply in the Delivery 2 report:

- **Application requirements & System operations:**
  - Restore the `venue-manager` role precondition on `submitVenue` (`POST /venues`) and alongside Venue ownership on `updateVenue`, `deleteVenue`, `unlistVenue`, `relistVenue`, `listVenueBookings`, and `cancelVenueBooking`.
  - Update Identity requirement (FR-35) from `X-User-Id` header trust to RS256 Bearer JWT validation against Group 4's JWKS (`sub`, `roles`).
  - Update US-5 scenarios to name a user with the `venue-manager` role.
- **REST API — Identity and access (rubric A5 & I3):**
  - Replace the two-header table (`X-User-Id`, `X-Service-Name`) with `Authorization: Bearer <jwt>` (RS256 verified at both Gateway and Places via `/.well-known/jwks.json`, `aud: "dcn-event-platform"`) and `X-Service-Name` (`events` or `tickets`, internal listener only).
  - Add the role-to-operation permission matrix (`client`, `promoter`, `venue-manager`, `admin` — noting `admin` has no extra privileges in Places).
  - Document considered alternatives (Gateway-only header trust; ADR-0008 user-id-only; immediate `X-Internal-Key` on all service calls) and why both-layers JWT validation + public/internal listener separation was chosen (ADR-0011).
  - Add threat/mitigation analysis covering: Gateway-bypass user/role spoofing on public `g5Url` (mitigated by JWKS RS256 verification in Places), `X-Service-Name` / `/bookings/*` spoofing on public ingress (mitigated by public listener restricting to `/venues*` + Bearer JWT only, isolating internal routes to the private network), token replay/expiry (mitigated by `exp` 1h + HTTPS), JWKS outage/rotation (mitigated by in-memory key cache + `kid` refresh).
- **Messaging and collaborations (rubric A4 & I6):**
  - Update *Booking confirmed*, *Booking cancelled*, and *Event cancelled* schemas to the shared `{ messageId, type, occurredAt, schemaVersion: 1, payload }` envelope, documenting AMQP properties (`persistent`, `messageId`, `type`, `contentType`) and `places.event-cancelled` + `places.event-cancelled.dlq`.
  - Note that the outbox row generates `messageId` once so retries reuse the same id, while Places keeps idempotent `DELETE` handling for `EventCancelled`.
- **Open points:**
  - Mark **L11** (immutable UUID `sub`, signed RS256 JWT) and **L12** (Gateway header sanitization and `/bookings/*` blocking) as resolved by Group 4's live stack and ADR-0011.
- **Messaging (Ratings refresh) and Open points (L13):**
  - On the `refreshRatings` passage, and on the sentence that G1 accepts the direct read (flow 5, L13): `GET /api/v1/ratings/venues` needs no user token; `X-Service-Name: places` is enough and informational, because Reviews does not authenticate on it; Reviews keeps uvicorn's default `Date` and will not strip it (`docs/groups/2026-12-09-g1-to-g5.md`). The clearing rule (FR-34) can cite that confirmation next to RFC 9110.
  - Leave open when that endpoint, and a Docker/Compose setup or hosted URL, will be live for Delivery 2.
  - `openapi.yaml` needs no edit. It does not describe Reviews' API.
- **G4's 2026-12-14 reply (`docs/groups/2026-12-14-g4-to-g5.md`):**
  - Identity and access: the Gateway removes `X-User-*` and `X-Service-Name` rather than overwriting `X-User-Id` and `X-User-Roles`, and forwards `Authorization` unchanged. Name the issuer `https://lo3ybtubmd.execute-api.eu-north-1.amazonaws.com` (no trailing slash) and `aud: "dcn-event-platform"`. Open points L11 and L12 can cite this reply.
  - Messaging and collaborations, *Event cancelled* (Table \ref{tab:event-cancelled}) and `places.event-cancelled` wherever the report names it: the queue and its DLQ take the `g5.` prefix G4's broker requires, once the code renames them. The broker is G4's Amazon MQ, user `g5-places`, publishing on the exchange `places`.
  - Deployment (rubric G3): the integrated demo points at G4's production Gateway and Amazon MQ; locally, G4's Compose runs the Gateway on `localhost:8080` with `JWT_ISSUER=http://localhost:8080`.
  - Demo (rubric A5, I3, G2): the `client` and `venue-manager` accounts are registered in Users, and G4 grants `venue-manager`; the user logs in again before the demo.
  - `openapi.yaml` needs no edit.
