# Places validates RS256 JWTs via JWKS and enforces the `venue-manager` role

> **Status:** Accepted (supersedes [ADR-0008](./0008-places-takes-only-the-user-id.md), 2026-12-09).

Places validates user tokens directly using Group 4's RS256 JWKS endpoint (`/.well-known/jwks.json`) in addition to the Gateway's edge validation, and requires the `venue-manager` role on Venue submission and on every Venue Manager operation alongside ownership (`callerId === venue.venueManagerId`). Group 4's live Users service already implements `client`, `promoter`, `venue-manager`, and `admin` roles (with new users registering as `client` and an `admin` assigning roles via `PATCH /users/:id/roles`), which removes ADR-0008's original objection that nobody owned role assignment, while Delivery 2 rubric items **A5** and **I3** require documented role-based access control and a live `401` / `403` (wrong role) / `2xx` demonstration.

## Decision

1. **Validate RS256 JWTs at both the Gateway and Places.** Group 4's AWS API Gateway HTTP API validates tokens at the edge, overwrites `X-User-Id` and `X-User-Roles`, strips `X-Service-Name`, and forwards `Authorization: Bearer <jwt>`. Places validates the `Authorization` Bearer JWT directly against Group 4's public JWKS (verifying RS256 signature, `iss`, `aud: "dcn-event-platform"`, and `exp`), reads the user's immutable UUID from `sub` and their roles from `roles` (a comma-separated string in Group 4's tokens; defensively parsed as either comma-separated string or array), and ignores untrusted `X-User-Id` and `X-User-Roles` headers.
2. **Role and ownership matrix.**
   - **Any authenticated role** (`client`, `promoter`, `venue-manager`, `admin`): `GET /venues` (`searchVenues`), `GET /venues/{venueId}` (`getVenue`), `GET /venues/{venueId}/availability` (`checkAvailability`). `GET /venues` stays JWT-protected, matching Group 4's live Gateway routes and Delivery 1.
   - **`venue-manager` role**: `POST /venues` (`submitVenue`).
   - **`venue-manager` role AND Venue ownership (`sub === venue.venueManagerId`)**: `PATCH /venues/{venueId}`, `DELETE /venues/{venueId}`, `POST /venues/{venueId}/unlist`, `POST /venues/{venueId}/relist`, `GET /venues/{venueId}/bookings`, `DELETE /venues/{venueId}/bookings/{bookingId}`.
   - **`admin` role**: carries no special privileges in Places (it is a Users-service role for role management in Group 4); an `admin` without `venue-manager` has read-only access in Places.
   - **Internal services** (`X-Service-Name`): `events` may call `GET /venues`, `GET /venues/{venueId}`, `POST /bookings`, `GET /bookings?eventId=...`, and `DELETE /bookings/{bookingId}`; `tickets` may call `GET /venues/{venueId}`.
3. **Separate public and internal listeners to prevent spoofing.** Group 4's AWS API Gateway proxies to Places over a public `g5Url` (no VPC Link). To ensure internet callers cannot bypass the Gateway to reach `/bookings/*` or spoof `X-Service-Name: events` on `/venues*`:
   - The **public / Gateway-facing ingress** (`g5Url`) exposes **only** `/venues` and `/venues/*` and accepts **only** RS256 Bearer JWTs (rejecting `X-Service-Name` and returning `404` on `/bookings/*`).
   - The **internal listener** (bound on the private Docker Compose network, not exposed publicly) serves `/venues*` and `/bookings*` and accepts `X-Service-Name: events | tickets` (as well as valid RS256 Bearer JWTs for local/integration testing).

## Considered options

- **Keep ADR-0008 (user id only, no roles, trust `X-User-Id`).** Rejected. Fails rubric **A5** and **I3** because Places would have no role-based `403` check and no distinction between user roles. ADR-0008's main objections no longer hold: Group 4 already stores and assigns `venue-manager` (via `admin`), and every registered user starts with `client` so `roles` is never empty.
- **Validate at the Gateway only (trust `X-User-Id` and `X-User-Roles` headers).** Rejected. Because Group 4's AWS API Gateway proxies over the public internet to `g5Url` without a VPC Link, anyone who discovers `g5Url` could bypass the Gateway and forge arbitrary `X-User-Id` and `X-User-Roles` headers. Validating the RS256 JWT in Places via JWKS requires no shared secret with Group 4 and follows Richardson's Access Token pattern.
- **Require a shared `X-Internal-Key` header on all internal service calls immediately.** Rejected for Delivery 2. Group 2's already-implemented `ResilientHttpClient` sends only `X-Service-Name: events` (and Group 3's spec sends only `X-Service-Name: tickets`). Isolating `X-Service-Name` and `/bookings/*` to the private internal listener eliminates public spoofing with zero breaking changes to Group 2 or Group 3; an optional shared `INTERNAL_SERVICE_KEY` (or mTLS) remains the straightforward upgrade if cross-network service-to-service calls are introduced later.
- **Validate RS256 JWTs at both Gateway and Places + enforce `venue-manager` + isolate public and internal listeners (chosen).** Defense in depth against Gateway bypass, zero breaking changes for peers, and clean alignment with A5, I3, and G2.

## Consequences

- Directly satisfies **A5**, **I3**, and **G2**: missing or invalid JWT returns `401`, a `client` / `promoter` / `admin` without `venue-manager` calling `POST /venues` gets `403`, a `venue-manager` calling `POST /venues` gets `201`, and a different `venue-manager` mutating someone else's Venue gets `403`.
- Because all six Venue Manager operations check **both** the `venue-manager` role and `venueManagerId` ownership, revoking a user's `venue-manager` role in Group 4 immediately blocks further mutations on their Venues once their token expires (max 1h), while preserving `venueManagerId` immutability.
- Places caches Group 4's JWKS keys in memory (refreshing on unknown `kid` with rate limiting), so request authentication does not make a network call to Users on every request. Automated tests sign real RS256 JWTs with a local test RSA keypair rather than disabling verification.
- Delivery 1 open points **L11** (immutable UUID `sub`, signed JWT) and **L12** (Gateway header sanitization and `/bookings/*` blocking) are settled.
- `GLOSSARY.md` (`Venue Manager`), `openapi.yaml` (`bearerAuth` + `service`), and the Delivery 2 report (requirements, operations, endpoints table, Identity and access, threat/mitigation table) are updated accordingly.
- On 2026-12-09 G2 confirmed that the internal listener still accepting `X-Service-Name: events` leaves their client as it is (`docs/groups/2026-12-09-g2-to-g5.md`).
