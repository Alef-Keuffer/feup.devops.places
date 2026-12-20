# Resilience patterns

Places must keep taking Bookings when something it depends on fails. We implement two patterns, each against a different failure: the outbox against the loss of the message broker (R1), and two replicas behind a proxy against the loss of one Places process (R2). A third pattern, beyond the two the rubric asks for, keeps search working while Reviews is down (ADR-0002). R1 and R2 run on one laptop with `docker compose up`, and both demos run on production (ADR-0014).

| | R1 | R2 |
|------------------|-----------------------------------------|-----------------------------------------|
| Pattern | Transactional outbox, publisher confirms, reconnection with backoff | Two replicas behind Nginx, with failover, probes and graceful shutdown |
| Failure | The broker is unreachable | One replica stops or crashes |
| Pointer | `src/messaging/outbox-relay.ts`, `src/messaging/rabbitmq.ts`, `src/bookings/outbox.ts`, `src/health.ts` | `docker-compose.yml`, `nginx/nginx.conf`, `src/server.ts`, `src/health.ts` |
| Demo | `scripts/demo.sh r1`: an `iptables` rule on the production host | `./scripts/demo.sh r2`: over ssh, `docker compose kill places-1`, then `stop` |

: The two resilience patterns. \label{tab:resilience}

## R1: a broker outage does not stop Bookings

Billing and Events learn about every Booking from a message, and the broker belongs to another group. If the broker is down when a Booking is made, Places could refuse the Booking, which ties our availability to G4's, or accept it and lose the message, so Billing never charges it. We use neither.

The message is written to the `outbox` table in the same PostgreSQL transaction as the Booking (`src/bookings/outbox.ts`, ADR-0006), Richardson's transactional outbox [@richardson2019, sec. 3.3.7]^["Publish an event or message as part of a database transaction by saving it in an OUTBOX in the database." (p. 98)], so an outage can neither lose it nor fail the Booking. A relay (`src/messaging/outbox-relay.ts`) publishes the rows afterwards, and three mechanisms keep it safe while the broker is down:

- **Publisher confirms.** A row is marked sent only after the broker confirms the publish, and a batch stops at the first row that is not confirmed, so order by `seq` holds and a lost publish is retried on the next tick [@rabbitmq-confirms]^["Therefore a client that's written a protocol frame or a set of frames (e.g. a published message) to its socket cannot assume that the message has reached the server and was successfully processed."; "By nack'ing one or more messages, the broker indicates that it was unable to process the messages and refuses responsibility for them; at that point, the client may choose to re-publish the messages."].
- **Reconnection with backoff.** `RabbitMQManager` (`src/messaging/rabbitmq.ts`) retries after 1 s, doubling up to 30 s, so a broker that is coming back is not flooded with reconnections [@newman2021, ch. 12]^["You will likely need to have a delay before retrying. If the initial time-out or error was caused by the fact that the downstream microservice was under load, then bombarding it with additional requests may well be a bad idea." (PDF p. 496)], with up to 25 % random jitter so the two replicas do not retry together.
- **Readiness stays green.** `/health/ready` answers `503` only when PostgreSQL is unreachable or the replica is shutting down. With the broker down it answers `200` with `"rabbitmq": "degraded"`. Answering `503` would make Nginx drop both replicas, and a broker outage would become a total outage (ADR-0012).

| Setting | Value | Why |
|--------------------|---------|---------------------------------------------|
| Poll interval | 1 s | Billing does not need the message sooner; a shorter interval only adds queries at NFR-1's load. |
| Batch size | 50 | Bounds one tick's work and keeps *Booking confirmed* ahead of the same Booking's *Booking cancelled*. |
| Confirm timeout | 5 s | Far above a healthy confirm (milliseconds), short enough that a hung broker does not stall the relay. |

: R1 settings (constants in `src/messaging/`). \label{tab:r1-settings}

Two limits. A confirm means the broker accepted the message on the `places` exchange, not that a queue received it: Places does not publish with `mandatory`, so with no queue bound the broker drops the message and still confirms it [@rabbitmq-confirms]^["For unroutable messages, the broker will issue a confirm once the exchange verifies a message won't route to any queue (returns an empty list of queues)."]. In the shared deployment Billing's queue is bound (L7 in Open points). And if Places stops between the confirm and marking the row, the message is sent twice, which is why consumers deduplicate by Booking id.

**Demo.** The demo runs on production, where the broker is Group 4's Amazon MQ, which every group uses. Stopping it would break every group's demo, so `scripts/demo.sh r1` cuts off only Places instead (ADR-0014 decision 7). Over ssh it inserts one rule at the top of the host's `DOCKER-USER` chain. The rule drops TCP from the addresses of `places-1` and `places-2` to the broker's addresses on port 5671. Docker sends only container traffic through `DOCKER-USER`, and the rule matches only those two source addresses, so the host and every other container keep the broker. The rule also drops packets of the open connection, so Places notices the outage only when two heartbeats go missing, up to about two minutes with Amazon MQ's 60 s heartbeat.

`/health/ready` then answers `200` with `"rabbitmq":"degraded"`, and a `POST /bookings` with `X-Service-Name: events` answers `201`. `/metrics` shows `places_outbox_pending 1` and `places_rabbitmq_connected 0`. When the presenter continues, the step deletes every rule it tagged. The gauge returns to `1` and `places_outbox_pending` to `0`, as the panels *R1 · Outbox Pending Depth* and *R1 · RabbitMQ Connection* show on production Grafana. A shell `trap` removes the rule on a normal exit, a failed check, Ctrl-C and a closed terminal. The step then cancels its Booking and deletes its demo Venue.

## R2: losing one replica does not stop Places

Two replicas, `places-1` and `places-2`, are built from one `Dockerfile` and sit behind one Nginx (`nginx/nginx.conf`) that forwards `:8080` to their public listener and `:8081` to their internal one. Five mechanisms work together:

- **Failover.** Each upstream has `max_fails=1 fail_timeout=5s`, and `proxy_next_upstream` retries a failed request once on the other replica [@newman2021, ch. 12]^["On the other hand, a 503 Service Unavailable or a 504 Gateway Time-out could be considered temporary errors and could justify a retry." (PDF p. 496)]. The connect timeout is 2 s.
- **Probes.** Each replica has a Compose healthcheck on `/health/ready` every 5 s, and Nginx starts only when both are healthy, Richardson's Health check API [@richardson2019, sec. 11.3.1]^["It would be pointless for the deployment infrastructure to route HTTP requests to a service instance until it’s ready to process them." (p. 366); "The deployment infrastructure periodically invokes this endpoint to determine the health of the service instance and takes the appropriate action if it’s unhealthy." (p. 367)].
- **Graceful shutdown.** On `SIGTERM` a replica starts answering `503` on `/health/ready`, closes both listeners, waits up to 10 s for requests in flight (`src/server.ts`, with `stop_grace_period: 15s` in `docker-compose.yml`), stops the workers, closes the PostgreSQL pool and exits `0`.
- **Outbox leader failover.** One replica relays the outbox, so messages leave in order. It holds a PostgreSQL advisory lock (`pg_try_advisory_lock`) on its own connection. When it dies PostgreSQL releases the lock [@postgresql-locking, sec. 13.3.5]^["Once acquired at session level, an advisory lock is held until explicitly released or the session ends."] and the other replica takes it on its next one-second tick.
- **Competing consumers.** Both replicas consume `g5.event-cancelled` with manual acknowledgement after commit, so a message the dead replica had not acknowledged goes to the survivor [@rabbitmq-confirms]^["When manual acknowledgements are used, any delivery (message) that was not acked is automatically requeued when the channel (or connection) on which the delivery happened is closed."].

Two replicas are the least that survive losing one [@newman2021, ch. 12]^["Having more than one microservice instance makes sense as it allows you to tolerate the failure of one of those instances and still have a chance of delivering the required functionality." (PDF p. 502)], and NFR-1's 20 requests per second needs no more. Kubernetes would add rolling updates and periodic health checks, but Compose is the class default, the project must run locally, and a cluster for one service adds nothing here. Nginx retries only connection errors, timeouts and `502`/`503`/`504` (`proxy_next_upstream error timeout http_502 http_503 http_504`) and does not set `non_idempotent` (ADR-0012), so a `POST` is not retried automatically if a replica drops mid-flight; Events resolves an uncertain `POST /bookings` with `GET /bookings?eventId=` (`findEventBooking`).

Prometheus scrapes each replica directly (`observability/prometheus/prometheus.yml`), not through Nginx, because counters read through a load balancer would jump between processes.

Limits. `docker kill` is a manual stop, so Docker applies neither `restart: on-failure` (local) nor `restart: unless-stopped` (production) to it, and the replica stays down until `docker start places-1`; Places stays available through the failover, not through a restart, and we do not claim self-healing. Both replicas share one PostgreSQL and one RabbitMQ, which are single points of failure that R2 does not cover.

**Demo.** On production, `./scripts/demo.sh r2` sends 40 requests, 0.1 s apart, to `GET /venues` on the public host `https://places.16-170-80-134.sslip.io` with a Venue Manager's token. Meanwhile it runs Docker Compose on the EC2 host over ssh:

1. `docker compose kill places-1`: every request answers `200`, and the container exits `137`. If `places-1` held the outbox lock, `docker compose logs places-2` shows `Acquired outbox relay leader advisory lock`. The script then starts `places-1` and waits until it is healthy.
2. `docker compose stop places-1`: every request answers `200`, the log shows `Received shutdown signal; draining Places`, and the container exits `0`. The script starts `places-1` again.
3. In the production *O1 · Request Rate (req/s)* panel, which splits by replica, the stopped replica's line drops to zero and the other's rises.

## Beyond the rubric: a Reviews outage does not stop search

The rubric asks for two patterns. This third one follows a decision from Delivery 1 (ADR-0002), and it covers a failure that R1 and R2 do not: the loss of Reviews.

A Venue's Rating belongs to Reviews (G1), which runs on G1's Render deployment (ADR-0013), outside our control, and can be slow or down. If search asked Reviews for each Venue's Rating, every search would wait on Reviews and fail with it, against NFR-7, and the minimum Rating filter could not be part of the SQL query. Each synchronous call to another service lowers availability [@richardson2019, sec. 3.4.1]^["If you want to maximize availability, you must minimize the amount of synchronous communication." (p. 104)].

Places keeps a copy of each Rating in its own `venue` table (`rating_average`, `rating_stamped_at`), Richardson's replicated data [@richardson2019, sec. 3.4.2]^["A service maintains a replica of the data that it needs when processing requests." (p. 105)]. Richardson keeps the replica current from the events that the service owning the data publishes. Reviews publishes none, so `refreshRatings` (`src/workers/refresh-ratings.ts`) reads every Rating with one `GET /api/v1/ratings/venues` when Places starts and then every five minutes (`RATINGS_REFRESH_INTERVAL_MS`, 300000 ms by default). Search, the minimum Rating filter and `getVenue` read only the copy, and no request to Places calls Reviews.

- **A failed refresh changes nothing.** A refresh fails when Reviews does not answer within 3 s (`AbortSignal.timeout`), answers a status other than `2xx`, or sends JSON that does not parse or does not match the expected list. Places logs a warning and leaves every Rating as it was, and the next tick tries again. A successful refresh writes in one transaction, so a database error halfway through also leaves the copy as it was.
- **Only an answer changes the copy.** An answer replaces a Rating only with one stamped no earlier, and removes the Rating of a Venue missing from it when that Rating is stamped no later than the answer's `Date` header (Messaging and collaborations, FR-33, FR-34).
- **A Rating does not expire.** While Reviews is down, each Venue keeps the Rating it holds, however old, and the minimum Rating filter goes on using it. A Venue that has no Rating keeps none, so a search with a minimum Rating leaves it out (FR-14) until a refresh reads one.
- **Startup does not wait for Reviews.** The first refresh runs in the background, so a replica serves requests whether Reviews answers or not. When `REVIEWS_URL` is unset, the worker does nothing.

Limits. While Reviews is down, a Rating can be older than five minutes, and a review removed in Reviews stays in the Rating until Reviews answers again. Both replicas run the refresh, and the stamp rule keeps an older answer saved later from rolling a Rating back (ADR-0002).

**Evidence.** `tests/ratings.test.ts` checks that a refresh keeps every Rating unchanged and logs one warning on an HTTP `500`, a timeout, malformed JSON and an invalid payload (the four tests named *keeps cached Ratings untouched and logs a warning on …*). The test *search, the minimum Rating filter and getVenue keep serving the cached Rating after a failed refresh* lets a refresh fail on a `503`, then calls `GET /venues/{venueId}` and `GET /venues?city=Porto&minRating=4.5` and gets the Venue with its cached Rating from both. The pattern has no demo step, because Reviews is G1's deployment and we cannot stop it (ADR-0012).
