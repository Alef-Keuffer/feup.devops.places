# Resilience patterns

Places must keep taking Bookings when something it depends on fails. We implement two patterns, each against a different failure: the outbox against the loss of the message broker (R1), and two replicas behind a proxy against the loss of one Places process (R2). Both can be shown on one laptop with `docker compose up`.

| | R1 | R2 |
|------------------|-----------------------------------------|-----------------------------------------|
| Pattern | Transactional outbox, publisher confirms, reconnection with backoff | Two replicas behind Nginx, with failover, probes and graceful shutdown |
| Failure | RabbitMQ is down | One replica stops or crashes |
| Pointer | `src/messaging/outbox-relay.ts`, `src/messaging/rabbitmq.ts`, `src/bookings/outbox.ts`, `src/health.ts` | `docker-compose.yml`, `nginx/nginx.conf`, `src/server.ts`, `src/health.ts` |
| Demo | `docker compose stop rabbitmq` | `docker kill places-1`, `docker stop places-1` |

: The two resilience patterns. \label{tab:resilience}

## R1: a broker outage does not stop Bookings

Billing and Events learn about every Booking from a message, and the broker belongs to another group. If the broker is down when a Booking is made, Places could refuse the Booking, which ties our availability to G4's, or accept it and lose the message, so Billing never charges it. We use neither.

The message is written to the `outbox` table in the same PostgreSQL transaction as the Booking (`src/bookings/outbox.ts`, ADR-0006), so an outage can neither lose it nor fail the Booking. A relay (`src/messaging/outbox-relay.ts`) publishes the rows afterwards, and three mechanisms keep it safe while the broker is down:

- **Publisher confirms.** A row is marked sent only after the broker confirms the publish, and a batch stops at the first row that is not confirmed, so order by `seq` holds and a lost publish is retried on the next tick [@rabbitmq-confirms].
- **Reconnection with backoff.** `RabbitMQManager` (`src/messaging/rabbitmq.ts`) retries after 1 s, doubling up to 30 s, with up to 25 % random jitter so the two replicas do not retry together.
- **Readiness stays green.** `/health/ready` answers `503` only when PostgreSQL is unreachable or the replica is shutting down. With the broker down it answers `200` with `"rabbitmq": "degraded"`. Answering `503` would make Nginx drop both replicas, and a broker outage would become a total outage (ADR-0012).

| Setting | Value | Why |
|--------------------|---------|---------------------------------------------|
| Poll interval | 1 s | Billing does not need the message sooner; a shorter interval only adds queries at NFR-1's load. |
| Batch size | 50 | Bounds one tick's work and keeps *Booking confirmed* ahead of the same Booking's *Booking cancelled*. |
| Confirm timeout | 5 s | Far above a healthy confirm (milliseconds), short enough that a hung broker does not stall the relay. |

: R1 settings (constants in `src/messaging/`). \label{tab:r1-settings}

Two limits. A confirm means the broker accepted the message on the `places` exchange, not that a queue received it: Places does not publish with `mandatory`, so with no queue bound the broker drops the message and still confirms it. In the shared deployment Billing's queue is bound (L7 in Open points). And if Places stops between the confirm and marking the row, the message is published twice, which is why consumers deduplicate by Booking id.

**Demo.** Stop RabbitMQ (`docker compose stop rabbitmq`), then send `POST localhost:8081/bookings` with `X-Service-Name: events`: it answers `201`, `/metrics` shows `places_outbox_pending 1` and `places_rabbitmq_connected 0`, and `/health/ready` answers `200` with `"rabbitmq":"degraded"`. After `docker compose start rabbitmq` the gauge goes back to `1` and `places_outbox_pending` to `0`. The dashboard panels *Outbox Pending Depth* and *RabbitMQ Connection* show the same.

## R2: losing one replica does not stop Places

Two replicas, `places-1` and `places-2`, are built from one `Dockerfile` and sit behind one Nginx (`nginx/nginx.conf`) that forwards `:8080` to their public listener and `:8081` to their internal one. Five mechanisms work together:

- **Failover.** Each upstream has `max_fails=1 fail_timeout=5s`, and `proxy_next_upstream` retries a failed request once on the other replica. The connect timeout is 2 s.
- **Probes.** Each replica has a Compose healthcheck on `/health/ready` every 5 s, and Nginx starts only when both are healthy.
- **Graceful shutdown.** On `SIGTERM` a replica starts answering `503` on `/health/ready`, closes both listeners, waits up to 10 s for requests in flight (`src/server.ts`), stops the workers, closes the PostgreSQL pool and exits `0`.
- **Outbox leader failover.** One replica relays the outbox, so messages leave in order. It holds a PostgreSQL advisory lock (`pg_try_advisory_lock`) on its own connection. When it dies PostgreSQL releases the lock and the other replica takes it on its next one-second tick.
- **Competing consumers.** Both replicas consume `places.event-cancelled` with manual acknowledgement after commit, so a message the dead replica had not acknowledged goes to the survivor.

Two replicas are the least that survive losing one, and NFR-1's 20 requests per second needs no more. Kubernetes would add rolling updates and active health checks, but Compose is the class default, the project must run locally, and a cluster for one service adds nothing here. The retry also applies to `POST` (`non_idempotent`), because a request that failed to connect was not processed. The cost: a `POST /bookings` that Places committed and whose connection then dropped is retried on the other replica and answers `409` (`/problems/event-already-booked`) although the Booking exists. Events resolves it with `GET /bookings?eventId=` (`findEventBooking`). We accept this over answering `502` to every request in flight when a replica dies.

Prometheus scrapes each replica directly (`observability/prometheus/prometheus.yml`), not through Nginx, because counters read through a load balancer would jump between processes.

Limits. `docker kill` is a manual stop, so Docker does not apply `restart: on-failure` to it and the replica stays down until `docker start places-1`; Places stays available through the failover, not through a restart, and we do not claim self-healing. Both replicas share one PostgreSQL and one RabbitMQ, which are single points of failure that R2 does not cover.

**Demo.** With the system up, run a request loop (`for i in $(seq 1 120); do curl -s -o /dev/null -w "%{http_code}\n" -H "Authorization: Bearer $TOKEN" localhost:8080/venues; sleep 0.25; done | sort | uniq -c`) and, meanwhile:

1. `docker kill places-1`: every request answers `200`, and `docker logs places-2` shows `Acquired outbox relay leader advisory lock`. Then `docker start places-1`.
2. `docker stop places-1`: every request answers `200`, the log shows `Received shutdown signal; draining Places`, and the container exits `0`.
3. In the *Request Rate* panel, which splits by replica, the stopped replica's line drops to zero and the other's rises.
