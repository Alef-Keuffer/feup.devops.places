# Security design and implementation

Places validates the user's signed token itself and checks the user's role (ADR-0011, which supersedes ADR-0008). This section describes that design. The *Identity and access* subsection of the REST API section still describes delivery 1's design, in which the Gateway forwards `X-User-Id` and Places takes no roles, and must be brought in line with this one.

## Authentication

Users (G4) registers users and issues JWTs signed with RS256; the public keys are at `/.well-known/jwks.json`. The token carries the user's UUID in `sub`, the issuer in `iss`, the audience `dcn-event-platform` in `aud`, an expiry in `exp` and the roles in `roles`, either as a comma-separated string (G4's format) or an array (`src/auth/index.ts`), as Richardson describes JWTs [@richardson2019, sec. 11.1.2]^["JWT is standard way to securely represent claims, such as user identity and roles, between two parties." (p. 356)]. A new user is a `client`, and an `admin` assigns other roles through G4's `PATCH /users/:id/roles`. The user sends `Authorization: Bearer <jwt>`, and Places never sees a password.

## Where tokens are validated

Both the Gateway and Places validate (ADR-0011). The Gateway is G4's. G4 tells us that it requires a token on every `/venues` and `/venues/*` route, answers `404` to `/bookings/*`, removes `X-User-*` and `X-Service-Name`, and passes `Authorization` to Places unchanged. Places verifies every Bearer token with `authenticate` (`src/auth/index.ts`), mounted on `/venues` of both listeners (`src/app.ts`): signature against G4's JWKS (`JWKS_URI`), RS256 only, `iss` and `aud` as configured, and `exp` and `sub` present with `sub` a UUID. Any failure answers `401`. `JWT_PUBLIC_KEY_PEM` replaces the network fetch for offline use and tests. Places never reads `X-User-Id` or `X-User-Roles`, so a forged header changes nothing.

We validate in Places as well, as Richardson's Access token pattern has each service do [@richardson2019, sec. 11.1.2]^["A service invoked by the API gateway needs to know the principal making the request. It must also verify that the request has been authenticated." (p. 354); "The service uses the token to validate the request and obtain information about the principal." (p. 354)], because G4's Gateway reaches Places over the public internet, with no private link. If Places trusted headers, anyone who found its address could skip the Gateway and claim any identity. Verifying a signature needs only G4's public key, so we share no secret with G4.

## Roles and permissions

The roles are `client`, `promoter`, `venue-manager` and `admin`. Places checks the role itself and, for the operations on one Venue, that the caller is that Venue's Venue Manager, because only Places knows who submitted each Venue [@richardson2019, sec. 11.1.2]^["A service can implement role-based authorization for URLs and for service methods. It can also implement ACLs to manage access to aggregates." (p. 356); "It’s generally not practical for the API gateway to implement ACLs that control access to individual domain objects, because that requires detailed knowledge of a service’s domain logic." (p. 356)]. Table \ref{tab:roles} follows the code (`src/venues/routes.ts`, `src/bookings/routes.ts`, `src/bookings/venue-routes.ts`) and `openapi.yaml`.

| Operation | Endpoint | Allowed | Otherwise |
|-----------------------|-------------------------------------------------|-----------------------------------------|------------|
| `searchVenues` | `GET /venues` | Any user with a valid token, or Events (internal listener) | `401` |
| `getVenue` | `GET /venues/{venueId}` | Any user with a valid token, Events, Tickets | `401` |
| `checkAvailability` | `GET /venues/{venueId}/availability` | Any user with a valid token | `401`; `403` for a service |
| `submitVenue` | `POST /venues` | Role `venue-manager` | `401`; `403` for another role or a service |
| `updateVenue`, `deleteVenue`, `unlistVenue`, `relistVenue` | `PATCH`, `DELETE /venues/{venueId}`, `POST .../unlist`, `POST .../relist` | Role `venue-manager`, and `sub` equals the Venue's `venueManagerId` | `401`; `403` for another role, another manager or a service; `404` for no such Venue |
| `listVenueBookings`, `cancelVenueBooking` | `GET /venues/{venueId}/bookings`, `DELETE /venues/{venueId}/bookings/{bookingId}` | Same as the row above | Same |
| `requestBooking`, `findEventBooking`, `cancelBooking` | `POST /bookings`, `GET /bookings?eventId=`, `DELETE /bookings/{bookingId}` | Events only (`X-Service-Name: events`), internal listener only | `404` on the public listener; `401` or `403` on the internal one |

: Who may call which operation. \label{tab:roles}

An `admin` has no extra rights in Places. The ownership check on Venue operations runs in the transaction that locks the Venue's row (`lockOwnVenue`, `src/venues/routes.ts`), so the check and the change see the same Venue. Places reads roles from the token, so revoking a role in G4 takes effect when the token expires [@richardson2019, sec. 11.1.2]^["there’s no practical way to revoke an individual JWT that has fallen into the hands of a malicious third party. The solution is to issue JWTs with short expiration times, because that limits what a malicious party could do." (p. 357)].

## Two listeners

The public listener (`:3000`) serves only `/venues*`, accepts only Bearer tokens and answers `401` to any request with `X-Service-Name`. The internal listener (`:3001`) also serves `/bookings*`, `/metrics` and `/health/*`, and accepts `X-Service-Name` as the identity of Events and Tickets, because Events and Tickets send nothing else. Nginx exposes them as `:8080` and `:8081`, and only `:8080` is meant for the Gateway.

## Alternatives considered

- **Trust the Gateway's headers and take no roles** (delivery 1, ADR-0008). Rejected: a request that bypasses the Gateway can claim any identity, and Places could not return `403` for a role.
- **Validate only at the Gateway.** Rejected for the same bypass.
- **A shared key header for Events and Tickets.** Rejected for now: Events and Tickets send only `X-Service-Name`, so it would break them. Confining that header to the internal listener removes the public spoof without changing their side. A key or mutual TLS is the upgrade if the internal listener is ever reachable from outside the platform's network.
- **Ownership only, no role.** Rejected: A5 and I3 need roles, and Places could not return a `403` for one.

## Threats and mitigations

| Threat | Mitigation | Left over |
|--------------------------------|--------------------------------------------|---------------------------------|
| Forged or altered token | Signature checked against G4's key, RS256 only, so `alg: none` and HS256 are refused (`src/auth/index.ts`) | None known |
| Expired token, or another audience or issuer | `exp`, `iss`, `aud` checked; `401` | A stolen token can be replayed until `exp` |
| Gateway bypass with forged `X-User-Id` or `X-User-Roles` | The headers are never read | None |
| A caller of the public port claiming to be Events | `X-Service-Name` answers `401` on `:3000`; `/bookings*` answers `404` there (`src/app.ts`) | The internal listener is exposed, see below |
| A Venue Manager changing another's Venue | Role and `sub` checked under a row lock; `403` | None known |
| A user without the role submitting Venues | `requireRole('venue-manager')`; `403` | None |
| A secret in the repository | Secrets only from the environment; `.env` is ignored; `.env.example` holds placeholders; a gitleaks scan of the whole history found nothing | None known |
| A token or password in the logs | Log lines carry method, route, status and correlation id, not headers | None known |
| G4's key set unreachable | `jose` keeps the keys it has fetched | Not tested for a cold start |
| A flood of requests | None | No rate limit in Places or Nginx |

: Threats and mitigations. \label{tab:threats}

The internal listener is exposed in our Compose file. `docker-compose.yml` publishes Nginx's `:8081` on every interface of the host, so anyone who can reach the host can send `X-Service-Name: events` and call `POST /bookings`. ADR-0011 says the internal listener is not public, and that holds only if the deployment keeps `:8081` on a private network, which the repository does not enforce. The same file publishes PostgreSQL (`:5432`), the RabbitMQ management port (`:15672`) and Grafana, which admits anonymous Viewers. These are local conveniences with placeholder passwords and must not be reachable in a shared deployment.

## Demo: 401, 403 and success

1. Show the roles in each token: `echo $TOKEN | cut -d. -f2 | base64 -d` prints `roles`. Use one `client` and one `venue-manager` token.
2. `curl -i localhost:8080/venues` with no token answers `401` with `application/problem+json`.
3. `POST /venues` with the `client` token answers `403`.
4. `POST /venues` with the `venue-manager` token and a valid body answers `201`.
5. `PATCH /venues/{id}` with a second `venue-manager` token answers `403`, and with the Venue's own token `204`.
6. `POST localhost:8080/bookings` with `X-Service-Name: events` answers `404`, `GET localhost:8080/venues` with that header answers `401`, and `localhost:8080/metrics` answers `404`; the same booking on `localhost:8081` answers `201`.

The steps above were run against the Compose system with tokens signed by us and `JWT_PUBLIC_KEY_PEM` set to our public key. For the demo, the tokens come from G4's Users service: we register the accounts, and G4 gives them `venue-manager`, since only an `admin` can change roles. The automated tests sign real RS256 tokens with a generated key and cover the `401`, `403` and success paths without turning verification off (`tests/auth.test.ts`, `tests/venues.test.ts`).
