# Security design and implementation

Places validates the user's signed token itself and checks the user's role (ADR-0011, which supersedes ADR-0008). This section describes that design.

## Authentication

Users (G4) registers users and issues JWTs signed with RS256. It publishes the public keys at `/.well-known/jwks.json`. The token carries the user's UUID in `sub`, the issuer in `iss`, the audience `dcn-event-platform` in `aud`, an expiry in `exp` and the roles in `roles`, either as a comma-separated string (G4's format) or an array (`src/auth/index.ts`), as Richardson describes JWTs [@richardson2019, sec. 11.1.2]^["JWT is standard way to securely represent claims, such as user identity and roles, between two parties." (p. 356)]. A new user is a `client`, and an `admin` assigns other roles through G4's `PATCH /users/:id/roles`. The user sends `Authorization: Bearer <jwt>`, and Places never sees a password.

## Where tokens are validated

Both the Gateway and Places validate (ADR-0011). The Gateway is G4's. G4 tells us that it requires a token on every `/venues` and `/venues/*` route, answers `404` to `/bookings/*`, removes `X-User-*` and `X-Service-Name`, and passes `Authorization` to Places unchanged. Places verifies every Bearer token with `authenticate` (`src/auth/index.ts`), mounted on `/venues` of both listeners (`src/app.ts`): signature against G4's JWKS (`JWKS_URI`), RS256 only, `iss` and `aud` as configured, and `exp` and `sub` present with `sub` a UUID. Any failure answers `401`. `JWT_PUBLIC_KEY_PEM` replaces the network fetch for offline use and tests. Places never reads `X-User-Id` or `X-User-Roles`, so a forged header changes nothing.

We validate in Places as well, as Richardson's Access token pattern has each service do [@richardson2019, sec. 11.1.2]^["A service invoked by the API gateway needs to know the principal making the request. It must also verify that the request has been authenticated." (p. 354); "The service uses the token to validate the request and obtain information about the principal." (p. 354)], because G4's Gateway reaches Places over the public internet, with no private link. If Places trusted headers, anyone who found its address could skip the Gateway and claim any identity. Verifying a signature needs only G4's public key, so we share no secret with G4.

\Needspace{30\baselineskip}

## Roles and permissions

The roles are `client`, `promoter`, `venue-manager` and `admin`. Places checks the role itself and, for the operations on one Venue, that the caller is that Venue's Venue Manager, because only Places knows who submitted each Venue [@richardson2019, sec. 11.1.2]^["A service can implement role-based authorization for URLs and for service methods. It can also implement ACLs to manage access to aggregates." (p. 356); "It’s generally not practical for the API gateway to implement ACLs that control access to individual domain objects, because that requires detailed knowledge of a service’s domain logic." (p. 356)]. Table \ref{tab:endpoints} maps each operation to its REST endpoint. Table \ref{tab:roles} follows the code (`src/venues/routes.ts`, `src/bookings/routes.ts`, `src/bookings/venue-routes.ts`) and `openapi.yaml`.

| Operation | Allowed | Otherwise |
|----------------------------|------------------------------------|------------------------------------|
| `searchVenues` | Any user with a valid token, or Events (internal listener) | `401`; `403` for Tickets |
| `getVenue` | Any user with a valid token, Events, Tickets | `401` |
| `checkAvailability` | Any user with a valid token | `401`; `403` for a service |
| `submitVenue` | Role `venue-manager` | `401`; `403` for another role or a service |
| `updateVenue`, `deleteVenue`, `unlistVenue`, `relistVenue` | Role `venue-manager`, and `sub` equals the Venue's `venueManagerId` | `401`; `403` for another role, another Venue Manager or a service; `404` for no such Venue |
| `listVenueBookings`, `cancelVenueBooking` | Same as the row above | Same |
| `requestBooking`, `findEventBooking`, `cancelBooking` | Events only (`X-Service-Name: events`), internal listener only | `404` on the public listener; `401` or `403` on the internal one |

: Who may call which operation. \label{tab:roles}

An `admin` has no extra rights in Places. The ownership check on Venue operations runs in the transaction that locks the Venue's row (`lockOwnVenue`, `src/venues/routes.ts`), so the check and the change see the same Venue. Places reads roles from the token, so revoking a role in G4 takes effect when the token expires [@richardson2019, sec. 11.1.2]^["there’s no practical way to revoke an individual JWT that has fallen into the hands of a malicious third party. The solution is to issue JWTs with short expiration times, because that limits what a malicious party could do." (p. 357)].

## Two listeners and production internal host

The public listener (`:3000`) serves only `/venues*`, accepts only Bearer tokens and answers `401` to any `/venues*` request with `X-Service-Name` and `404` to `/bookings*`. The internal listener (`:3001`) also serves `/bookings*`, `/metrics` and `/health/*`, and accepts `X-Service-Name` as the identity of Events and Tickets, because Events and Tickets send nothing else. Nginx exposes them as `:8080` and `:8081`, and only `:8080` is meant for the Gateway. On G4's integrated Compose stack, the internal listener (`g5-places:3001`) stays on the private network (ADR-0011, decision 3); on the local stack (`docker-compose.yml`), Nginx binds `:8081` on the host for local testing.

In production (`docker-compose.prod.yml` and `Caddyfile`, ADR-0011 decision 4 and ADR-0013), G2 Events (`51.21.190.127`) and G3 Ticketing (`13.53.98.231`) run on separate EC2 instances and cannot reach a private Compose network, yet their services call our internal listener (`POST /bookings`, `GET /bookings`, `DELETE /bookings/{bookingId}`, and `GET /venues*` for G2; `GET /venues/{venueId}` for G3). Caddy therefore terminates TLS with Let's Encrypt certificates for three `sslip.io` hosts and is the only container bound to host ports `80` and `443` (IPv4 `0.0.0.0` only, so Docker's userland proxy preserves the caller's IPv4 address):

- **`PUBLIC_HOST`** (<https://places.16-170-80-134.sslip.io>): proxies to `nginx:8080` (the public listener) and serves as G4's `g5Url`.
- **`INTERNAL_HOST`** (<https://places-internal.16-170-80-134.sslip.io>): proxies to `nginx:8081` (the internal listener) behind an IP allowlist. In `Caddyfile`, the matcher `@outsider not remote_ip 51.21.190.127 13.53.98.231` triggers `respond @outsider 403`, refusing every other source before `reverse_proxy nginx:8081`. The `remote_ip` matcher matches the IP address of the immediate peer, and `not` inverts it [@caddy-matchers]^["By remote IP address (i.e. the IP address of the immediate peer or the address set via PROXY protocol)."; "This matcher is commonly paired with the `not` matcher to invert the match."].
- **`OBSERVABILITY_HOST`** (<https://observability.16-170-80-134.sslip.io>): Grafana and the Prometheus UI behind one `basic_auth` login, except the routes of the shared Overview (Section \ref{production-topology-three-hosts-and-ip-allowlist} and the end of Section \ref{threats-and-mitigations}).

Places' application code is unchanged: it still trusts `X-Service-Name` on `:3001`, while Caddy's TLS keeps those calls private in transit and the `remote_ip` allowlist restricts who can reach the internal listener (ADR-0011, decision 4).

### When a peer changes address

G2 has confirmed access to the internal host (Section \ref{production-topology-three-hosts-and-ip-allowlist}) and will give us advance notice of changes to its auto-assigned address. G3 has not confirmed whether its address is an Elastic IP, or whether Ticketing's production `PLACES_URL` points to the internal host; Ticketing calls Places only as an optional fallback, so neither blocks it (Section \ref{production-topology-three-hosts-and-ip-allowlist}). We follow the procedure in `docs/demo-runbook.md` when an address changes.

1. Coordinate any planned stop/start with the peer and remove the old address from Caddy's live allowlist before release. If the address has already changed, remove the old entry immediately.
2. Confirm the replacement address with the peer, update the allowlist in `Caddyfile`, redeploy and verify that Caddy has loaded the change.
3. Ask the peer whose address changed to repeat its own call against the production internal host from its EC2 instance and confirm `200`: G2 `GET /venues` with `X-Service-Name: events`, G3 `GET /venues/{venueId}` with `X-Service-Name: tickets`. Repeat the same request from outside the allowlist and confirm `403`.

## Alternatives considered

- **Trust the Gateway's headers and take no roles** (delivery 1, ADR-0008). Rejected: a request that bypasses the Gateway can claim any identity, and Places could not return `403` for a role.
- **Validate only at the Gateway.** Rejected for the same bypass.
- **A shared key per caller (`X-Service-Key` checked against secrets in environment variables)** (ADR-0011, decision 4). Stronger than an IP allowlist, because it authenticates the caller rather than its network address. Newman names API keys and mutual TLS as ways for one service to authenticate another [@newman2021, ch. 11]^["Other authentication schemes can be used besides mutual TLS. A common example is the use of API keys" (PDF p. 466)]. Rejected for Delivery 2: Events and Tickets send only `X-Service-Name`, so requiring a shared key would need a code change in Places and changes in both G2 and G3 days before the deadline. Confining `X-Service-Name` to the internal listener (behind Caddy's IP allowlist in production) avoids breaking peers now, and a per-caller shared key or mutual TLS remains the upgrade if the allowlist's risks materialise. With mutual TLS, the server authenticates the client [@newman2021, ch. 11]^["When a client talks to a server using mutual TLS, the server is able to authenticate the client" (PDF p. 466)].
- **G2 forwarding the Promoter's JWT on `/bookings*`** (as G2 does towards Tickets; ADR-0011, decision 4). Rejected: validating a user token on `/bookings*` would replace the service rule ("`events` may call `/bookings*`") with per-user rules on Bookings, reopening ADR-0011 decision 2, and G3 Ticketing has no user token when it calls `GET /venues/{venueId}`.
- **Ownership only, no role.** Rejected: A5 and I3 need roles, and Places could not return a `403` for one.

\Needspace{42\baselineskip}

## Threats and mitigations

| Threat | Mitigation | Left over |
|----------------------------|--------------------------------------------|----------------------------|
| Forged or altered token | Signature checked against G4's key, RS256 only, so `alg: none` and HS256 are refused (`src/auth/index.ts`) | None known |
| Expired token, or another audience or issuer | `exp`, `iss`, `aud` checked; `401` | A stolen token can be replayed until `exp` |
| Gateway bypass with forged `X-User-Id` or `X-User-Roles` | The headers are never read | None |
| A caller of the public port claiming to be Events | `X-Service-Name` answers `401` on `:3000`; `/bookings*` answers `404` there (`src/app.ts`) | None on the public host; internal host relies on Caddy's allowlist (below) |
| A peer releases an IP address | Remove the old address from Caddy's live allowlist before release or immediately on learning of an unexpected change (ADR-0011, decision 4) | A stale entry could let the next holder of the address claim to be Events or Tickets. The peer's new address receives `403` until allowed. |
| Co-tenants on G2's or G3's host | Caddy's `remote_ip` allowlist admits only `51.21.190.127` and `13.53.98.231`, with TLS in transit (ADR-0011) | Any process on G2's or G3's host can call the internal listener as `events` or `tickets`; upgrade is `X-Service-Key` |
| A deploy that skips the `Caddyfile` | `docker-compose.prod.yml` resets the host ports of PostgreSQL, Nginx, Prometheus, Loki, Tempo and Grafana (`!reset []`), mounts `./Caddyfile:/etc/caddy/Caddyfile:ro`, and `scripts/deploy.sh` deploys with both Compose files (ADR-0011, ADR-0013, ADR-0014) | The allowlist and the observability login live in Caddy rather than Places, so bypassing `docker-compose.prod.yml` or `Caddyfile` would expose `:8081`, Grafana's anonymous Viewer and Prometheus' unauthenticated query API; verify an outsider gets `403` and `401` after deploy |
| Production logs and traces read on the observability host | One Caddy `basic_auth` login before Grafana and the Prometheus UI; without it, only the Overview's stored queries run (ADR-0014) | Anyone with the gate's password reads every production log and trace; graders receive it, so it is rotated after grading ([#196](https://github.com/Alef-Keuffer/feup.devops.places/issues/196)) |
| A Venue Manager changing another's Venue | Role and `sub` checked under a row lock; `403` | None known |
| A user without the role submitting Venues | `requireRole('venue-manager')`; `403` | None |
| A secret in the repository | Secrets only from the environment; `.env` is ignored; `.env.example` holds placeholders; a gitleaks scan of the whole history found nothing | None known |
| A token or password in the logs | Log lines carry method, route, status and correlation id, not headers | None known |
| G4's key set unreachable | `jose` keeps the keys it has fetched | Not tested for a cold start |
| A flood of requests | None | No rate limit in Places or Nginx |

: Threats and mitigations. \label{tab:threats}

In local development (`docker-compose.yml`), Nginx binds `:8081` alongside PostgreSQL (`:5432`), RabbitMQ's management port (`:15672`) and Grafana (which admits anonymous Viewers) on the host for convenience with placeholder passwords. In production (`docker-compose.prod.yml`), the `local-only` profile omits the local broker, PostgreSQL, Nginx and the observability services reset their host port mappings, and Caddy is the sole internet-facing container, enforcing TLS and the `remote_ip` allowlist in `Caddyfile` (ADR-0011 decision 4, ADR-0013). On the observability host, Caddy asks for one `basic_auth` login before Grafana and the Prometheus UI, so Prometheus, which has no login of its own, is never public, and Grafana's anonymous Viewer, which we assume can read every log and trace, is reachable only behind it (ADR-0014 decision 2). The shared Overview's routes skip the login (ADR-0014 decision 3): its page (`/public-dashboards/*`), Grafana's static assets (`/public/*`), the shared dashboard query API (`/api/public/*`) and the app plugin settings (`/api/plugins/<id>/settings`). Through them a caller runs only the Prometheus and Loki queries stored on the Overview, not a query of its own [@grafana-shared-dashboards]^["Externally shared dashboards can only execute the queries stored on the original dashboard."], and reads the plugin settings Grafana's frontend needs. Grafana sends `X-Frame-Options: deny` on every page; on the shared routes only, Caddy removes it and sends `Content-Security-Policy: frame-ancestors https://alef-keuffer.github.io`, so only the grader panel on GitHub Pages may frame the Overview. We did not use Grafana's `allow_embedding` setting, because it would let any site frame the gated Grafana too. The bcrypt hash and the Grafana admin password live only in the host's `.env`.

## Demo: 401, 403 and success

1. Show the roles in each token: `echo $TOKEN | cut -d. -f2 | base64 -d` prints `roles`. Use one `client` and one `venue-manager` token.
2. `curl -i localhost:8080/venues` with no token answers `401` with `application/problem+json`.
3. `POST /venues` with the `client` token answers `403`.
4. `POST /venues` with the `venue-manager` token and a valid body answers `201`.
5. `PATCH /venues/{id}` with a second `venue-manager` token answers `403`, and with the Venue's own token `204`.
6. With the `X-Service-Name: events` header, `POST localhost:8080/bookings` answers `404` and `GET localhost:8080/venues` answers `401`. The metrics endpoint at `localhost:8080/metrics` answers `404`. The same booking on `localhost:8081` answers `201`.

The steps above were run against the Compose system with tokens signed by us and `JWT_PUBLIC_KEY_PEM` set to our public key. For the demo, the tokens come from G4's Users service: we register the accounts, and G4 gives them `venue-manager`, since only an `admin` can change roles. The automated tests sign real RS256 tokens with a generated key and cover the `401`, `403` and success paths without turning verification off (`tests/auth.test.ts`, `tests/venues.test.ts`).
