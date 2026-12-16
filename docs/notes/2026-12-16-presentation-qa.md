# Delivery 2 presentation: questions and prepared answers

Group 5 (Places). Prepared on 2026-12-16 as a mock oral exam. One agent played the professor and another played the group. The questions and answers were checked against the repo at `4e3ce47`, against `origin/main`, and against GitHub. Nothing was run live: not the stack, the tests or a load test.

Each answer carries a status:

- **SOLID**: defend it as written.
- **CONCEDE**: a real gap. Say so, explain why it was accepted, and name the fix.
- **REBUT**: the professor's premise is wrong. Show the evidence.

Contents:

1. Part 1: the 50 questions and answers, grouped by theme, ending with the ranked gaps to fix before the presentation.
2. Part 2: the professor's 13 follow-ups and their answers.
3. Part 3: the professor's verdicts on the rebuttals, and a grade for every answer.

# Part 1: the 50 questions


## A. Architecture and service boundaries

### Q1. One service in a microservices course
**Question:** Your subsystem is one deployable with one database. Your argument rests on three operations that need Venues and Bookings together. Suppose I split off only search, as a read model fed by your own outbox messages. Which of your NFRs would it actually break? Is "one team of five" an architectural argument or an organisational one?
**Answer:** A search read model fed by the outbox would break NFR-2. NFR-2 says that once Places has answered a Booking, a cancellation, an unlist or a relist, every later availability check and search reflects it. The relay polls every second, so the read model would always lag behind our own answers. It would also put NFR-1 at risk, because "N consecutive free days" is one SQL query today: a range subtraction over the Venue's Bookings. Splitting off Bookings instead would bring back the `deleteVenue` race. Today `deleteVenue` locks the Venue row and checks for Bookings that haven't ended, in one transaction. After a split it would need a saga, or a check across services that a Booking can slip past. "One team of five" is organisational, I agree. It is Conway's-law reasoning, and alone it would not justify the decision. The technical arguments are NFR-2, the delete race and the single search query. The team size only says a split buys us nothing to set against those costs.
**Evidence:** `docs/adr/0005-places-is-one-service.md:9-15`; `report/1-application-requirements.md:390` (NFR-2); `src/messaging/outbox-relay.ts:12` (1 s poll); `src/venues/repository.ts:140-175` (search in one query); `src/venues/routes.ts:87-96` (delete under `FOR UPDATE`).
**Status:** SOLID
**Fix if conceded:** —

### Q2. Who owns availability
**Question:** ADR-0001 says only the owner of the calendar can serialise competing Booking requests. G2's Event also has dates. What stops G2's Event dates from drifting away from your Booking's days, and who reconciles them when they do?
**Answer:** Places never reads Event dates. Events sends the Europe/Lisbon dates of the Event's start and end as `firstDay` and `lastDay` (L10), and Places owns the calendar from then on. A Booking's days never change (FR-23), so the only legal way for G2 to move an Event is a Rebooking. A Rebooking replaces the Booking atomically or changes nothing, and G2's `postponeEvent` uses it. If G2 changed an Event's dates without a Rebooking, nothing in Places would notice. Keeping its Event consistent with its Booking is G2's job, and `GET /bookings?eventId=` (`findEventBooking`) gives G2 the authoritative Booking to compare against. We run no reconciliation job. Two services hold overlapping facts, and Places is the source of truth for the days.
**Evidence:** `docs/adr/0001-places-owns-bookings.md:3`; `docs/adr/0007-rebooking-replaces-a-booking-atomically.md:3-5`; `report/5-open-points.md:28` (L10); `src/bookings/repository.ts:200-216`.
**Status:** SOLID
**Fix if conceded:** —

### Q3. Architecture diagram versus production [GOTCHA]
**Question:** In production a Gateway request goes through Caddy, then Nginx, then a replica, and G2 and G3 pass an IP allowlist. Your Figure 1 draws the Gateway and Tickets pointing straight at Nginx, with no Caddy and no observability stack. A1 says the diagram must match what runs. Which stack does Figure 1 describe?
**Answer:** Figure 1 is the logical view: our services, our database, the Gateway, the broker and the peers, with every arrow labelled, which is what A1 lists. It is not a picture of any one stack. In the demo we show it across two stacks. The local stack has Nginx, two replicas and PostgreSQL. The integrated stack has the peers, and it runs a single `g5-places` with no Nginx. Caddy and the allowlist exist only in production, and the report describes them in prose in "Production topology" but draws them nowhere. The caption says "Places as deployed", and that overclaims. The fix is a caption that calls it the logical view and points to the production section, or a Caddy node in front of Nginx with the allowlist on the Events and Tickets arrows.
**Evidence:** `report/4b-service-apis-messaging.md:185-223` (no Caddy; caption "as deployed"); `report/4c-integration.md:80,103-116`; `docker-compose.prod.yml:27-42`; `Caddyfile:5-14`; `docs/project-grading-rubric.md:69` (A1).
**Status:** CONCEDE (real gap)
**Fix if conceded:** Change the caption to "logical view; production adds Caddy and an IP allowlist, Sec. Production topology", or add a Caddy node.

---

## B. Justification of the ADRs

### Q4. RabbitMQ instead of Kafka
**Question:** ADR-0009 rejects Kafka partly because "Groups 2, 3 and 4 already implemented RabbitMQ". The rubric says "we already knew it" is not enough. Leave the other groups aside: which concrete property of RabbitMQ do your two message types need that Kafka lacks? Is there a property you lose, such as replay for a consumer that joins late?
**Answer:** There are two concrete properties. The first is routing by type: the `places` topic exchange routes on the message type, so Billing binds one queue per type, Events binds only `BookingCancelled`, and nobody downloads and discards messages it doesn't handle. The second is per-message acknowledgement with a per-queue dead-letter exchange. We reject a malformed *Event cancelled* into `g5.event-cancelled.dlq` and keep consuming. In Kafka the consumer commits offsets per partition, so a poison message blocks everything behind it unless we build a dead-letter topic ourselves. What we lose is replay. A queue receives only the messages published after it is bound, so a consumer that binds late never sees earlier Bookings. Kafka would let it rewind its offset. We accept that because every consumer binds before the demo, and the outbox table still holds every message we ever sent if one ever had to be re-sent.
**Evidence:** `docs/adr/0009-rabbitmq-shared-broker.md:7-11`; `src/messaging/rabbitmq.ts:122-134`; `src/messaging/event-cancelled-consumer.ts:145-156`; `migrations/001_initial_schema.sql:45-53` (outbox never purged).
**Status:** SOLID
**Fix if conceded:** —

### Q5. The exclusion constraint against `SELECT ... FOR UPDATE`
**Question:** You rejected locking the Venue row because a future code path "could forget" the lock. Yet `createBooking` takes `FOR SHARE` on the Venue and `deleteVenue` takes `FOR UPDATE`, so you rely on lock discipline anyway. What exactly does the constraint buy you that the locks don't?
**Answer:** The locks protect different invariants: that the Venue is still Listed, that the price per day we bill is the current one, and that a Venue isn't deleted under a new Booking. `FOR SHARE` makes `createBooking` wait for a concurrent unlist or price change, which takes `FOR UPDATE` through `lockOwnVenue`. The constraint protects the one invariant that costs money and trust: no two Bookings of a Venue overlap. That rule holds for every writer, including a manual SQL fix, a future maintenance-block path (L1) or a second service writing the table. A path that forgets `FOR SHARE` books a Venue that was unlisted a millisecond earlier, or bills yesterday's price. A path that forgets an overlap lock double-books a Venue. So we spend lock discipline where a mistake is cheap and let the database enforce the expensive rule.
**Evidence:** `docs/adr/0003-postgres-exclusion-constraint.md:8,10`; `src/bookings/repository.ts:142-152`; `src/venues/routes.ts:32-36,87-96`; `migrations/001_initial_schema.sql:40`.
**Status:** SOLID
**Fix if conceded:** —

### Q6. ADR-0010's outbox claim [GOTCHA]
**Question:** ADR-0010 rejects Prisma partly because the outbox relay needs "advisory locking / `FOR UPDATE SKIP LOCKED`". Show me the `SKIP LOCKED` in your relay.
**Answer:** There isn't one, and ADR-0010 is wrong on that point. The relay uses only a session advisory lock, `pg_try_advisory_lock`, to elect one leader. Then it runs a plain `SELECT ... WHERE sent_at IS NULL ORDER BY seq LIMIT 50`. With a single leader, `SKIP LOCKED` would add nothing. We wrote the ADR before the relay and listed `SKIP LOCKED` as a design option, and the implementation chose leader election instead. The argument against Prisma still stands on the other two items: the `btree_gist` exclusion constraint and the conditional `rating_stamped_at` updates. We should strike `SKIP LOCKED` from the ADR.
**Evidence:** `docs/adr/0010-typescript-node-postgres-sql.md:10`; `src/messaging/outbox-relay.ts:204-207,323-330`; `grep -rn "SKIP LOCKED" src` finds nothing.
**Status:** CONCEDE (real gap)
**Fix if conceded:** In ADR-0010, replace "advisory locking / `FOR UPDATE SKIP LOCKED`" with "a session advisory lock for leader election".

### Q7. ADR-0011 says the role objection is gone [GOTCHA]
**Question:** ADR-0008 dropped roles because "if a user gets the role by asking for it, the role vets no one". ADR-0011 says G4's admin-assigned roles remove that objection. Yet G4 wrote to you that when you create accounts they will give you admin roles or whatever you need. So who vets a Venue Manager today?
**Answer:** No one vets a Venue Manager in a business sense, and that's fair. ADR-0011 fixed half of ADR-0008's objection: someone now owns role assignment, because only an `admin` can call `PATCH /users/:id/roles`. But G4 grants roles on request, as their message shows, so the role proves that an admin clicked, not that anyone checked the Venue. The `403` is real enforcement of a role, and that's what A5 and I3 ask for. Vetting is Venue approval, which is still out of scope. The honest wording would be "ADR-0011 settles who assigns the role, not who vets the user".
**Evidence:** `docs/adr/0011-jwt-validation-and-venue-manager-role.md:5,23`; `docs/adr/0008-places-takes-only-the-user-id.md:12,19`; `docs/groups/2026-12-14-g4-to-g5.md:12,24`; `report/5-open-points.md:11` (Venue approval out of scope).
**Status:** CONCEDE (real gap)
**Fix if conceded:** Add one line to ADR-0011 Consequences: roles are granted on request in Delivery 2, and Venue approval remains the vetting fix.

### Q8. Language choice
**Question:** ADR-0010 rejects Python because it "diverges from the Node/TypeScript tooling used by Groups 2, 3 and 4". Your services talk over HTTP and AMQP. Why does another group's language matter to your service at all?
**Answer:** At runtime it doesn't matter, and that clause is the weakest in the ADR. The real criteria are different. Team skill: a 12-day sprint in which every member ships PRs. One process: the HTTP listeners, the relay, the AMQP consumer and the Ratings refresh share one event loop, while Python's multi-worker ASGI needs extra machinery to aggregate `/metrics` across workers. And `pg` with plain SQL, because the exclusion constraint and the multirange search are PostgreSQL-specific. The one practical benefit of matching G2 and G3 was a shared vocabulary with them: the same `amqplib` envelope and confirm idioms, which sped up agreeing the message contract. It is a convenience, not an architectural reason.
**Evidence:** `docs/adr/0010-typescript-node-postgres-sql.md:7-11`; `src/server.ts:120-139` (relay and workers in one process).
**Status:** SOLID
**Fix if conceded:** —

---

## C. REST API and OpenAPI design

### Q9. One OpenAPI file, two listeners
**Question:** `openapi.yaml` has one server, `/`, and lists `/bookings` beside `/venues`. A client generated from it for the Gateway would call `POST /bookings` and get a `404`. How does a consumer of your spec know which listener serves which path?
**Answer:** Today only from the prose and the security schemes. The `info.description` says the public ingress serves only `/venues*` and answers `404` on `/bookings/*`, and every `/bookings` operation declares only the `service` scheme. Neither of those is machine-readable routing, though, so a generated client won't know. It is a real gap in the spec. The fix is two `servers` entries, a public one and an internal one, with a path-level `servers` override on `/bookings`, so generators pick the right base URL. The description also still says Events calls us "on the private internal network", which stopped being true in production when the internal host went behind Caddy's allowlist.
**Evidence:** `openapi.yaml:28-33,52-54`; `src/app.ts:53-63`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Add public and internal `servers` entries, and a path-level `servers` override on `/bookings*`.

### Q10. 422 for an unknown Venue, 404 for an unknown Booking
**Question:** `POST /bookings` with an unknown `venueId` answers `422`, but `DELETE /bookings/{id}` with an unknown id answers `404`. Defend the rule. Why is `replacesBookingId` pointing to another Event's Booking a `422` rather than a `409`?
**Answer:** The rule is about which resource is missing. A `404` means the target resource in the URI doesn't exist. For `DELETE /bookings/{id}` the Booking is the target, so it's `404`. For `POST /bookings` the target, the collection, exists, the body parses, and it refers to something that doesn't exist. RFC 9110 calls that `422`: the server understood the content but can't process the instructions. `replacesBookingId` follows the same rule. A Booking that doesn't exist, or belongs to another Event, is a dangling reference in the content, so it's `422 unknown-booking`. A `409` means a conflict with the current state of an existing resource, like `days-taken` or `booking-ended`. A Booking of another Event is not a state the caller can wait out or resolve. It is simply the wrong id.
**Evidence:** `report/4a-service-apis-rest.md:36,84,91-92`; `src/bookings/repository.ts:132-134,147-149`; `docs/adr/0007-rebooking-replaces-a-booking-atomically.md:25`.
**Status:** SOLID
**Fix if conceded:** —

### Q11. No pagination, no ETag, no idempotency key
**Question:** `GET /venues` returns every matching Venue, with images and Rooms, unpaged. `PATCH /venues/{id}` has no `If-Match`. `POST /venues` is not idempotent. Which of these hurts first at 1,000 Venues, and why did you leave all three out?
**Answer:** The unpaged search hurts first. At 1,000 Venues an unfiltered search returns every Venue with its image URLs and Rooms, roughly a megabyte or more, on the path NFR-1 measures. The other two are rarer failures. A lost update needs one manager editing in two tabs. A duplicate Venue needs a Gateway timeout followed by a retry. We left all three out for scope: Delivery 1 froze the API, and no NFR covered them. For Bookings, the one write that matters across services, we did think about idempotency: ADR-0007 chose `findEventBooking` over an `Idempotency-Key` table. The fixes, in order, are `limit` and a cursor on search, then `ETag` with `If-Match` on `PATCH`, then an idempotency key on `POST /venues`.
**Evidence:** `src/venues/repository.ts:140-175` (no `LIMIT`); `openapi.yaml` (no paging parameters); `docs/adr/0007-rebooking-replaces-a-booking-atomically.md:28`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Add `limit` and a cursor to `searchVenues` first. Talk track: name the order of the three fixes.

### Q12. API and message versioning
**Question:** Your REST paths have no version and `info.version` is `0.1.0`, while G1 uses `/api/v1`. Your outgoing envelope pins `schemaVersion: 1`, and your incoming parser accepts any `schemaVersion >= 1`. If G2 ships v2 of *Event cancelled* with `eventId` renamed, what happens to the message?
**Answer:** It fails our Zod schema, because `payload.eventId` is missing. We nack it without requeue, so it goes to `g5.event-cancelled.dlq`. The Booking is never cancelled, and nothing alerts: we log a warning, and there are no alert rules. Accepting `schemaVersion >= 1` is the Robustness principle, and it works for additive changes but not for a rename. We did not plan for a breaking change beyond the DLQ catching it safely. The plan would be: G2 publishes v1 and v2 side by side during a migration window, we parse both, and we add an alert on DLQ depth. For REST, we would add `/v1` before any breaking change.
**Evidence:** `src/messaging/envelope.ts:60-74`; `src/messaging/event-cancelled-consumer.ts:145-156`; `report/7-observability.md:25` ("There are no alert rules"); `openapi.yaml:4`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Talk track: dual publishing plus an alert on DLQ depth. Code: an alert rule on `g5.event-cancelled.dlq` depth.

---

## D. Messaging: outbox, idempotency, ordering, schemas

### Q13. The ordering argument for a single relay [GOTCHA]
**Question:** You run one outbox leader "so messages leave in order", so that *Booking confirmed* precedes *Booking cancelled*. Billing consumes them from two different queues, `g3.billing.BookingConfirmed` and `g3.billing.BookingCancelled`. What ordering guarantee survives two independent queues? If none, what does the single leader really buy you?
**Answer:** None survives to Billing. The single leader guarantees the order in which messages leave Places, and the report's sentence is literally about that. Once Billing reads the two types from two queues, it can see the cancel first. What actually saves us is ADR-0004: G3 confirmed that a *Booking cancelled* arriving first records the Booking as cancelled, and the late *Booking confirmed* creates no bill. The single leader really buys two things. It keeps two replicas from publishing the same rows at once, which would double the duplicates. And it gives a predictable `places_outbox_pending` figure. We should narrow the report's claim to "leave Places in order" and say that consumers must not rely on it.
**Evidence:** `report/6-resilience.md:43`; `report/4b-service-apis-messaging.md:24,53,153`; `docs/adr/0004-billing-from-booking-confirmed.md:14`; `docs/adr/0009-rabbitmq-shared-broker.md:11`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Change `report/6-resilience.md:43` and `4b:153` to say the order is kept only on the exchange, and that Billing tolerates cancel-before-confirm (ADR-0004).

### Q14. A poison row blocks the outbox
**Question:** Suppose one outbox row cannot be published: `prepareOutgoingMessage` throws on a bad payload, or the broker nacks it repeatedly. Your relay stops the batch at the first failure. What happens to every Booking message behind that row, and how would an operator find out?
**Answer:** Every message behind it waits, which is head-of-line blocking. The relay retries the same row every second, forever, and nothing gets past it. We chose this on purpose to keep `seq` order, but there is no retry count and no parking table. A bad payload would have to be a code bug, since our own code builds and validates the payload in the same transaction. A persistent nack is more plausible. An operator would see `places_outbox_pending` climbing on the dashboard and a "Failed to publish outbox message" warning every second with the `seq`. We have no alert rule, though, so someone has to be looking. The fix is an `attempts` column: after N failures, move the row to a parked state, alert, and keep going.
**Evidence:** `src/messaging/outbox-relay.ts:332-363`; `src/metrics.ts` (`places_outbox_pending`); `report/7-observability.md:25`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Add an `attempts` column and a parked state to `outbox`, plus an alert on `places_outbox_pending` greater than 0 for more than a minute.

### Q15. A redelivery loop on the consumer [GOTCHA]
**Question:** ADR-0009 praises per-queue DLX for isolating bad messages. In `processEventCancelledDelivery`, any database error leads to `nack(requeue=true)`, with no delay, no retry count and no delivery limit on a classic queue. If PostgreSQL rejects one message deterministically, what does your consumer do for the next hour?
**Answer:** It loops hot. The message is redelivered at once, fails, and is requeued again, with an error log each time. Only malformed JSON or a bad envelope reaches the DLQ. A deterministic database failure is unlikely, because `eventId` is a validated UUID and the handler is one `DELETE`. But the same loop runs during a PostgreSQL outage, when every message in flight spins and floods the logs. The queue is classic, with no `x-queue-type`, so there is no delivery limit. The fix is a quorum queue with `x-delivery-limit`, which dead-letters after N redeliveries. Or count attempts in a header and republish with a delay. Either needs G4's broker to permit it for `g5.` queues.
**Evidence:** `src/messaging/event-cancelled-consumer.ts:183-188`; `src/messaging/rabbitmq.ts:129-133`; `docs/adr/0009-rabbitmq-shared-broker.md:10`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Declare `g5.event-cancelled` as a quorum queue with `x-delivery-limit` (for example 10), or add a retry counter and a delay before requeueing.

### Q16. G2's exchange can stop your publishing [GOTCHA]
**Question:** At connect time you `checkExchange('events')` on the same channel you later publish on. If G2 deletes or renames `events`, what happens to *Booking confirmed* for Billing?
**Answer:** The connect fails. `checkExchange` on a missing exchange closes the channel, `assertTopology` throws, and the manager retries with backoff forever. The publisher never becomes connected. The outbox keeps every message, so nothing is lost, but nothing reaches Billing until `events` exists again. So a G2 failure stops our messages to G3. That coupling is real, and it goes against the spirit of R1. We did it so the consumer and the publisher share one healthy state. The fix is to check `events` and bind our queue on a separate channel, and to treat a missing `events` as "consumer degraded" while the confirm channel keeps publishing on `places`.
**Evidence:** `src/messaging/rabbitmq.ts:115-123`, `rabbitmq.ts:447` (`assertTopology(confirmChannel)`), `rabbitmq.ts:549-550`; `src/messaging/outbox-relay.ts:319`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Move `checkExchange`/`bindQueue` for `events` to the consumer channel setup, and let the publisher connect without it.

### Q17. "No separate message id" [GOTCHA]
**Question:** ADR-0004 says Places' messages "carry no separate message id" and consumers deduplicate by type and `bookingId`. ADR-0009 and the code put a `messageId` UUID in every envelope and AMQP property. Which is true, and which one should Billing deduplicate on? Is a Rebooking's *Booking cancelled* still unique by type and `bookingId`?
**Answer:** The code and ADR-0009 are true. Since the shared envelope was adopted on 9 December, every message carries a `messageId`, created once in the outbox row and reused on every retry. ADR-0004 is stale there, and the report's sentence at 4b:159 too. Billing should deduplicate on type plus `bookingId`, which is what G3 adopted. That is the business key: it also catches a second message about the same fact even with a different `messageId`. A relay duplicate has the same `messageId` anyway, so both keys work for that case. A Rebooking stays unique: the *Booking cancelled* carries the old Booking's id, and the *Booking confirmed* carries the new one's.
**Evidence:** `docs/adr/0004-billing-from-booking-confirmed.md:14`; `docs/adr/0009-rabbitmq-shared-broker.md:18`; `src/bookings/outbox.ts:69-73`; `report/4b-service-apis-messaging.md:11,159`; `docs/adr/0007-rebooking-replaces-a-booking-atomically.md:30`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Amend ADR-0004 and `4b:159`: the envelope has carried `messageId` since 2026-12-09, and the deduplication key stays type plus `bookingId`.

### Q18. A message confirmed but dropped
**Question:** You admit that without `mandatory` the broker confirms a message that no queue receives, and the relay marks it sent. On the shared broker, if G3 recreates Billing's queue during a redeploy, which Bookings are never billed? How would you even detect it?
**Answer:** Re-asserting an existing durable queue keeps its messages, so a normal redeploy is safe. But if G3 deletes the queue and recreates it, every Booking confirmed in that window is confirmed by the broker, marked sent by us, and never billed. We wouldn't detect it. The outbox guarantees delivery to the broker, not to a consumer, and the report says so as a limit. The fixes are to publish with `mandatory` and handle `basic.return` by keeping the row unsent, or to have G4 attach an alternate exchange to `places`, plus a periodic reconciliation of Bookings against Billing's venue charges.
**Evidence:** `report/6-resilience.md:32`; `src/messaging/rabbitmq.ts` (publish without `mandatory`).
**Status:** CONCEDE (real gap)
**Fix if conceded:** Publish with `mandatory: true` and treat a return as a failed publish, or add an alternate exchange.

---

## E. Data model and consistency

### Q19. Cancellation deletes the row
**Question:** Every cancellation runs `DELETE FROM booking`. Six months later, a Promoter claims the Venue Manager cancelled their Booking without reason. Where is the evidence in your system? Is the outbox, never purged, your audit log by accident?
**Answer:** Yes, by accident. The outbox row for *Booking cancelled* keeps `bookingId`, `cancelledBy: venue-manager`, the optional reason, `occurred_at` and the correlation id. Because we never purge it, it is the only durable record. The `booking` row itself is gone. The hard delete keeps the exclusion constraint and the "one Booking per Event" unique constraint simple, and that was the trade-off. The proper design is a `cancelled_at` column, with the exclusion constraint and the unique constraint made partial with `WHERE cancelled_at IS NULL`. Cancellation then becomes an `UPDATE`, and history stays queryable. If we ever purged the outbox, which Q49 suggests, we would first need that column.
**Evidence:** `src/bookings/repository.ts:83-96`; `src/messaging/event-cancelled-consumer.ts:60-66`; `migrations/001_initial_schema.sql:40-53`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Talk track now. Later: a `cancelled_at` column with partial `EXCLUDE ... WHERE (cancelled_at IS NULL)` and a partial unique index.

### Q20. Rebooking atomicity under a race
**Question:** Walk me through a Rebooking at the same moment as `cancelVenueBooking` on the old Booking, and then at the same moment as another Promoter's request for the old days. Which locks are taken, in what order, and can the two deadlock?
**Answer:** First case. The Rebooking takes `FOR UPDATE` on the old Booking row, deletes it, then takes `FOR SHARE` on the new Venue and inserts. `cancelVenueBooking` reads the Venue without a lock, then takes `FOR UPDATE` on the same Booking row. Whichever gets the row lock first wins. The other waits, and after the commit, Read Committed re-checks the row, finds it deleted and returns nothing. A Rebooking that comes second gets `422 unknown-booking`, and a cancellation that comes second gets `404`, as ADR-0007 says. They contend for only one row lock, so they can't deadlock. Second case. The other Promoter's insert hits the GiST constraint against the old row, which the Rebooking has deleted but not yet committed. It waits for the Rebooking. If the Rebooking commits, it is checked against the new Booking: it gets `409` only if the new days overlap its own. If the Rebooking rolls back, the old row stands and it gets `409`.
**Evidence:** `src/bookings/repository.ts:119-145,295-311`; `docs/adr/0007-rebooking-replaces-a-booking-atomically.md:15-25`; `report/4b-service-apis-messaging.md:168`.
**Status:** SOLID
**Fix if conceded:** —

### Q21. Clearing the cached Rating on an empty answer [GOTCHA]
**Question:** If Reviews answers `200 []` because its database was reset, it lost a migration, or a bug filtered everything, what does `refreshRatings` do to every Venue in Places? Is there any sanity check on `average`, such as a range of 0 to 5?
**Answer:** It clears every Rating stamped before the answer's `Date` header. Every Venue then drops out of minimum-Rating searches until Reviews answers correctly again. That is ADR-0002's rule for a Venue missing from the answer, applied to all of them at once, and we have no guard against it. `average` is an unbounded `z.number()`, so a `50` or a `-1` would be stored and would distort the filter. The refresh corrects itself once Reviews is right again, but within five minutes a bad answer silently corrupts the search filter. The fixes: bound `average` to G1's scale, and refuse to clear more than some share of Ratings in one refresh. An empty answer when we currently hold Ratings should log a warning and skip the clearing.
**Evidence:** `src/workers/refresh-ratings.ts:10-15,136-156`; `docs/adr/0002-cached-venue-rating.md:18-20`; `report/4b-service-apis-messaging.md:105`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** `average: z.number().min(0).max(5)`, and skip the clearing statement when `items` is empty while Ratings exist.

### Q22. *Event cancelled* racing a Booking request
**Question:** G2 cancels an Event while its `POST /bookings` for that Event is still in flight. *Event cancelled* reaches you first, finds nothing to delete and is acked. Then the Booking commits. Who ever cancels that Booking?
**Answer:** Nobody, in Places. The handler is idempotent by state: it deletes the Event's Booking if there is one, and it keeps no record when nothing was deleted. The late Booking commits, blocks the Venue's days, and *Booking confirmed* makes Billing create a charge. The only way out is for G2 to notice the `201` for an Event it has already cancelled and send `DELETE /bookings/{id}`. We never agreed that with G2. The fix is a tombstone: `handleEventCancelled` inserts the `eventId` into a `cancelled_event` table, and `createBooking` refuses an Event found there with `409`. That closes the race inside one database.
**Evidence:** `src/messaging/event-cancelled-consumer.ts:59-71`; `src/bookings/repository.ts:104-198`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** A `cancelled_event(event_id)` tombstone written by the handler and checked by `createBooking`.

### Q23. Unbounded Booking length [GOTCHA]
**Question:** What is the longest Booking Events can create? Can a `POST /bookings` from `2027-01-01` to `9999-12-31` succeed, and what does `checkAvailability` then return for that Venue?
**Answer:** There is no maximum duration, so yes, it can succeed. The only accidental limit is the amount: `NUMERIC(12, 2)` caps it near 10 billion euros. Roughly 2.9 million days at, say, 800 euros a day still fits, so the request gets `201`, and Billing receives a 2.3-billion-euro charge. One correction on availability: `findTakenDays` clamps `generate_series` to the window the caller asks for, so a two-week check returns at most 14 days, not millions. The expansion is only as large as the requested window, and that window is unbounded too. The caller is Events, a trusted service, but it is still a trust boundary, and we should cap a Booking's length and the availability window.
**Evidence:** `src/bookings/schema.ts:4-11`; `src/clock.ts:4`; `src/money.ts:5,24-26`; `src/venues/repository.ts:189-197` (clamped with `greatest`/`least`); `src/venues/schemas.ts:66-69`.
**Status:** CONCEDE (real gap; partial rebut on the `generate_series` claim)
**Fix if conceded:** Refine `BookingRequestSchema` and `AvailabilityQuery` with a maximum length (for example 365 days), answering `400`.

---

## F. Resilience patterns

### Q24. Readiness does not drive Nginx [GOTCHA]
**Question:** Your report and ADR-0012 say a `503` on `/health/ready` "would make Nginx drop both replicas". Open-source Nginx has no active health checks, and your `nginx.conf` has none. Which component reads `/health/ready` and changes routing because of it?
**Answer:** None does at runtime, and the report sentence is wrong. Open-source Nginx has only passive checks: `max_fails`, connection errors, timeouts and `502`/`503`/`504` on proxied requests. Our probes are a separate path that Nginx never calls. The Compose healthcheck reads `/health/ready`, but it only gates Nginx's first start through `depends_on: service_healthy`. So the degraded-readiness choice matters at startup: if readiness failed while the broker was down, a fresh `docker compose up` would never start Nginx. It doesn't matter for routing a running system. Failover in R2 works because a killed or draining replica refuses connections and Nginx retries the other one. We should rewrite the sentence, and the test name in `infra.test.ts` that says "active health failover".
**Evidence:** `report/6-resilience.md:22,41`; `docs/adr/0012-resilience-ha-and-log-aggregation.md:29`; `nginx/nginx.conf:8-16,28`; `docker-compose.yml:31-42,120-124`; `tests/infra.test.ts:32`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Rewrite `6-resilience.md:22,41` and ADR-0012:29: readiness gates Nginx's start, and runtime failover is passive. Rename the test.

### Q25. Nginx after `docker start places-1`
**Question:** Nginx resolves `places-1` and `places-2` once, at startup, with no `resolver` directive. If `places-1` comes back with a different IP, or Nginx itself restarts while `places-1` is dead, what happens?
**Answer:** Both failure modes are real. Nginx resolves upstream names when it loads its configuration. If `places-1` comes back with a new IP, Nginx keeps trying the old one, and failover hides it, so we silently run on one replica. If Nginx restarts while `places-1` is stopped, Docker's DNS has no record for it. Nginx exits with "host not found in upstream", and `unless-stopped` restarts it in a loop, which takes Places down. In the demo, `docker start` usually gets the same IP and we never restart Nginx, which is why we didn't see it. The fix is small on `nginx:1.27`: `resolver 127.0.0.11 valid=10s`, a `zone` in each upstream, and `resolve` on each server line.
**Evidence:** `nginx/nginx.conf:8-16`; `docker-compose.yml:112-124`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Add `resolver 127.0.0.11 valid=10s;`, `zone places_public 64k;` and `server places-1:3000 resolve ...` to both upstreams.

### Q26. Graceful shutdown order
**Question:** On `SIGTERM` you set `draining = true` and then close the listeners at once. With no `preStop`-style delay, what is the point of the readiness flip? A replica may still be finishing *Event cancelled* deliveries when the pool closes. Is a 15 s `stop_grace_period` enough for a 10 s HTTP drain followed by the consumer and relay shutdown?
**Answer:** The readiness flip does nothing for routing here; as I said for Q24, nothing reads it. The drain works because the listener closes immediately. Nginx sends `Connection: close`, so every request opens a new connection, and the next connect is refused and retried on the other replica. With Kubernetes we would need the preStop delay. On the consumer, I'd correct one thing: the pool doesn't close under in-flight deliveries. The order is HTTP drain, workers, then `eventCancelledConsumer.stop()`, which awaits every in-flight delivery, then the relay, the broker connection, and only then `pool.end()`. On the 15 seconds, you're right that it can be exceeded: a 10 s drain plus a relay tick waiting on a 5 s confirm. Docker then sends SIGKILL. That is safe, because unacked deliveries are requeued and unmarked outbox rows are re-sent. A safer setting would be about 25 s.
**Evidence:** `src/server.ts:38,56-74,155-184`; `src/messaging/event-cancelled-consumer.ts:240-246`; `nginx/nginx.conf:23`; `docker-compose.yml:7`.
**Status:** CONCEDE (real gap; partial rebut on the pool closing)
**Fix if conceded:** Raise `stop_grace_period` to 25s, or lower `HTTP_DRAIN_TIMEOUT_MS`. Reword the readiness flip in `6-resilience.md:42`.

### Q27. Advisory-lock failover under a network partition
**Question:** Your leader failover relies on PostgreSQL seeing the leader's TCP session drop. What happens if the leader's host freezes or the network partitions silently, with no RST? How long until `places-2` takes over, and is there a window in which both publish?
**Answer:** Then PostgreSQL keeps the session, and the lock with it, until TCP keepalive gives up. We set no keepalive on the pool, so that is the kernel default, about two hours on Linux. The outbox stalls rather than double-publishing, because `places-2` can't get the lock. There is one duplicate window. If the old leader can still reach the broker but has lost PostgreSQL, it can publish a row and then fail to mark it, and the new leader re-sends it. Consumers deduplicate, so that's tolerated. Our test simulates only `pg_terminate_backend`, so "immediate failover" holds for a killed container, not for a partition. The fix is `keepAlive: true` on the pg pool plus server-side `tcp_keepalives_idle` of a few seconds, or a lease-based lock with a timestamp.
**Evidence:** `src/messaging/outbox-relay.ts:197-247,332-370`; `src/db/pool.ts:5`; `tests/messaging-outbox-relay.integration.test.ts:176`; `docs/adr/0012-resilience-ha-and-log-aggregation.md:14,36`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** `new pg.Pool({ connectionString, keepAlive: true })` plus `tcp_keepalives_idle`. Scope "immediate" in ADR-0012 to a killed process.

### Q28. The R1 demo timing
**Question:** After `docker compose start rabbitmq`, how long until `places_outbox_pending` returns to 0? Your backoff caps at 30 s with jitter. Will the flush happen inside your demo slot, and what will you say if the examiner asks you to stop RabbitMQ a second time?
**Answer:** Reconnect attempts follow 1, 2, 4, 8, 16, then 30 seconds, each cut by up to 25 % jitter, so attempts land about 1, 3, 7, 15 and 31 seconds into the outage. Once the broker is up, the flush comes at the next attempt plus at most a 1 s poll, with a 5 s confirm timeout per message. If we keep the outage to about 10 seconds, the attempt at about 15 s catches the restarted broker and `places_outbox_pending` reaches 0 within about 20 s of stopping it. After a long outage we may wait up to 30 s plus RabbitMQ's own boot time. A second stop is fine: a successful connect resets the attempt counter to 0, so backoff starts at 1 s again. We can repeat with a different Booking, which the rubric allows.
**Evidence:** `src/messaging/rabbitmq.ts:24-27,99-111,492,549-550`; `src/messaging/outbox-relay.ts:12-13`; `report/6-resilience.md:21,24-30`.
**Status:** SOLID
**Fix if conceded:** —

---

## G. Observability patterns

### Q29. 409 counted as an error [GOTCHA]
**Question:** ADR-0003 says a `409 days-taken` is "a normal outcome, not an error". Your `http_request_errors_total` counts every status of 400 or above. During a busy booking day, what will your Error Rate panel tell an on-call operator?
**Answer:** The panel already separates them by class. It plots `sum by (replica, status_class)`, so 5xx is its own line, and a busy booking day raises only the 4xx line. An operator who cares about real failures reads the 5xx line. Where you're right: the 4xx line mixes expected conflicts (`409 days-taken`) with `401`/`403` probes. And the metric's name says "errors" for things ADR-0003 calls normal outcomes. If we defined an error SLI, it would be 5xx only, with 409 shown as a business metric per route.
**Evidence:** `src/metrics.ts:73-75`; `observability/grafana/dashboards/places-overview.json:102,107`; `report/7-observability.md:12,21`; `docs/adr/0003-postgres-exclusion-constraint.md:27`.
**Status:** REBUT (partial: the panel splits 4xx and 5xx; the 4xx line still mixes business conflicts)
**Fix if conceded:** —

### Q30. O2 cannot say why a request failed [GOTCHA]
**Question:** Your O2 question is "why did request X fail?". When Places answers `500`, the log line carries `errorName`, `errorCode`, the method and the route, with no message and no stack. Show me how an operator learns the cause from Loki.
**Answer:** From Loki alone, only partly. For a database error, `errorCode` is the SQLSTATE, such as `57P01` or `23503`, which narrows the cause. For anything else you get `errorName` like `TypeError`, the route and the replica, not the message. We left the message out so we couldn't leak secrets or SQL, and that went too far. On the local stack, each log line has `trace_id`, so the operator can jump to the Tempo trace, where the pg auto-instrumentation records the failed query's error. The fix is to log `err.message` and the stack through Pino's error serializer with the existing `redact` paths, and to keep the client response generic.
**Evidence:** `src/errors.ts:44-57`; `report/7-observability.md:31,37`; `src/tracing.ts:26-36`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Log `{ err: error }` (Pino serializer) in `problemHandler` for status 500 and above.

### Q31. Production is unobserved
**Question:** The scenario that matters, Gateway to Places to Amazon MQ to G2 and G3, runs in production. Production has no Prometheus, no Loki and no Tempo (`LOKI_URL: ""`). If step 7 fails live during the demo, how do you diagnose it?
**Answer:** With the same structured logs on stdout. Pino always writes JSON to stdout, so on the EC2 host `docker logs places-1` and `docker logs places-2`, filtered by the correlation id the script printed, shows the request, `Wrote outbox message` and, on the leader, `Published outbox message`. `/metrics` is on the internal listener in each container, so `docker exec` plus `curl` gives `places_outbox_pending` and `places_rabbitmq_connected`. Past the broker, we watch G2's and G3's APIs, as the script does. Leaving observability out of production was a deliberate trade-off: the `t3.small` has 2 GB, and O1 and O2 are graded on the stack where we cause the failures. It is a real gap for operating production, though.
**Evidence:** `docker-compose.prod.yml:11-12,44-55`; `docs/adr/0013-integration-deployment.md:48`; `src/logger.ts` (stdout always); `report/4c-integration.md:54`.
**Status:** CONCEDE (accepted trade-off)
**Fix if conceded:** Talk track: have the `docker logs ... | grep <correlationId>` command ready on the EC2 host during the demo.

### Q32. Correlation id against trace id
**Question:** You propagate both `X-Correlation-Id`, which you designed, and W3C `traceparent`, through OpenTelemetry. Why two? Does either cross into G2 or G3? Does G2 actually set `x-correlation-id` on *Event cancelled*?
**Answer:** They survive different things. `traceparent` lives in the request context. The relay publishes a second later, outside any request, so the trace breaks at the outbox. The correlation id is stored in the `outbox.correlation_id` column and copied to the `x-correlation-id` AMQP header, so it survives the outbox. That's why O2 is built on it. As for crossing groups, we send `x-correlation-id` on every *Booking confirmed* and *Booking cancelled*, but we have no confirmation that G2 or G3 log it. Our consumer reads the header from *Event cancelled* if present and works without it, and the repo has no evidence that G2 sets it. So O2 answers an intra-Places question across replicas and the outbox, not yet a cross-group one. Tracing is also off in production.
**Evidence:** `src/metrics.ts:92-97`; `src/bookings/outbox.ts:69-73`; `src/messaging/envelope.ts:161-173,228-232`; `src/messaging/event-cancelled-consumer.ts:141-142,170`; `docker-compose.prod.yml:11-12`.
**Status:** SOLID
**Fix if conceded:** —

---

## H. Security

### Q33. Unknown service name: 401 or 403? [GOTCHA]
**Question:** Your report says a request on the internal listener "with neither a valid Bearer token nor an allowed `X-Service-Name` is rejected as unauthenticated, with 401". Send `X-Service-Name: foo` to `:8081/bookings`. What comes back?
**Answer:** `403`. The code and the test agree, and the report is wrong. `requireService` answers `401` only when the header is missing. Any other value that isn't allowed is `ForbiddenError`, and `tests/app.test.ts` asserts exactly that, with `x-service-name: reviews`. The OpenAPI description words it correctly ("neither a valid Bearer JWT nor `X-Service-Name` is rejected with 401"). The report's word "allowed" makes it wrong. We'll fix the report line and the errors table, because I3 requires the codes to match the design.
**Evidence:** `report/4a-service-apis-rest.md:52,82`; `src/auth/index.ts:105-116`; `tests/app.test.ts:145-148`; `openapi.yaml:32-33`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** In `4a:52` and `4a:82`, drop "allowed": a missing header is `401`, and an unknown or disallowed `X-Service-Name` is `403`.

### Q34. G3's IP can book as Events
**Question:** The Caddy allowlist admits G2's and G3's addresses to every path, and Places trusts whatever `X-Service-Name` says. Can a process on G3's Ticketing host send `X-Service-Name: events` and `POST /bookings` with any `promoterId`? Why not at least restrict G3's address to `GET /venues/*` in Caddy, a three-line change?
**Answer:** Yes, it can. The allowlist authenticates an address, not a service, and `promoterId` comes from the body unchecked, so Billing would bill whichever Promoter that process names. The report records the co-tenant risk, but only as "any process can call as `events` or `tickets`". It doesn't spell out that G3's host can act as Events. Restricting G3's address to `GET /venues/*` in Caddy is cheap and closes the cross-service part. We should have done it. The real fix is still a per-caller key, `X-Service-Key`, which ADR-0011 names as the upgrade.
**Evidence:** `Caddyfile:10-14`; `src/auth/index.ts:105-116`; `src/bookings/schema.ts:4-11`; `report/8-security.md:73`; `docs/adr/0011-jwt-validation-and-venue-manager-role.md:26,41`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Add a Caddy matcher: `remote_ip 13.53.98.231` and not (`method GET` and `path /venues/*`) gets `403`.

### Q35. JWT validation details
**Question:** What do you do with `nbf`, clock skew, a token whose `roles` is an empty string, and a key rotation at G4? If G4's JWKS is unreachable when a replica cold-starts, what does every user get?
**Answer:** `jose` checks `nbf` whenever it is present. We set no `clockTolerance`, so skew tolerance is zero. An empty `roles` string becomes an empty list: the user can read Venues and gets `403` on anything that needs `venue-manager`. On rotation, an unknown `kid` triggers a refetch, rate-limited by `jose`'s 30-second cooldown. A cold start with the JWKS unreachable is worse than "everyone gets 401", and I need to correct our own report. A timeout or a non-200 gives `401`, after up to 5 s per request. A connection error is not a `JOSEError`, so our handler rethrows it and users get `500`. And the report's "`jose` keeps the keys it has fetched" is wrong after 10 minutes: `jose`'s `cacheMaxAge` forces a reload before verifying, so a warm replica also fails once a JWKS outage passes 10 minutes. The Gateway bypass stays blocked throughout, because we fail closed.
**Evidence:** `src/auth/index.ts:41-79`; `report/8-security.md:79`; `jose@6.3.1` `dist/webapi/jwks/remote.js:10-24,44,68` (lockfile `package-lock.json:4257-4259`).
**Status:** CONCEDE (real gap; correction: a network failure gives `500`, and the cache expires after 10 min)
**Fix if conceded:** `createRemoteJWKSet(url, { cacheMaxAge: Infinity })`, map any key-fetch failure to `401` (or `503`), and fix row `8-security.md:79`.

### Q36. Ownership "under a row lock"
**Question:** The threat table says the role and `sub` are "checked under a row lock" for every Venue Manager operation. `listVenueBookings` and `cancelVenueBooking` use `assertVenueManager`, a plain `SELECT` with no lock. Does it matter here? If not, why does the report claim it?
**Answer:** It doesn't matter, but the report overstates it. The four Venue operations (update, delete, unlist, relist) use `lockOwnVenue`, which is `FOR UPDATE`. The two Booking operations use a plain `SELECT`. That's harmless because `venue_manager_id` never changes: no endpoint can set it, and `VenueChanges` excludes it. A check that can't go stale needs no lock. In `cancelVenueBooking`, the Booking row itself is locked `FOR UPDATE`, and a concurrent `deleteVenue` makes us answer `404`. The threat-table row should say "checked in the same transaction; under a row lock for changes to the Venue".
**Evidence:** `report/8-security.md:33,75`; `src/bookings/repository.ts:52-67,260-261,296-308`; `src/venues/routes.ts:32-36`; `src/venues/schemas.ts:56-59`.
**Status:** CONCEDE (real gap, wording only)
**Fix if conceded:** Reword `8-security.md:75`.

### Q37. Secrets and rate limiting
**Question:** Where does the Amazon MQ password live on the EC2 host, who can read it, and how would you rotate it? You list "no rate limit" as a leftover. With `POST /venues` open to any `venue-manager` and Venues Listed at once, what does one malicious account do to your search?
**Answer:** The password is in `PROD_RABBITMQ_URL` in `.env` in the deploy checkout, mode `600`, readable by `ec2-user`, root, and anyone who can `docker inspect` the containers. It is in plain text, with no secrets manager. To rotate, G4 changes `g5-places`'s password on Amazon MQ, we edit `.env`, and we run `docker compose up -d`, which recreates the replicas. The outbox covers the gap. On search, one `venue-manager` account can submit thousands of Venues, each with unbounded image and Room arrays up to Express's 100 kB body limit. All of them are Listed at once and returned by every unpaged search. That is stored-data denial of service, not a request flood. The mitigations are paging, array limits, a per-account Venue quota, and rate limiting in Nginx with `limit_req`.
**Evidence:** `report/8-security.md:77,80`; `.env.example:13-15`; `docs/demo-runbook.md:32` (`.env` mode `600`); `src/venues/schemas.ts:46-48`; `src/venues/repository.ts:140-175`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Add `.max()` to the `images`/`rooms`/`equipment` arrays, and `limit_req` in `nginx.conf`. Talk track for rotation.

---

## I. Deployment, Docker and CI

### Q38. Deploys take Places down
**Question:** `scripts/deploy.sh` runs `docker compose up -d --build`, which recreates both replicas together and runs migrations on start. So what are your two replicas for during a deploy? What happens if a migration is not backward compatible with the replica that is still running?
**Answer:** During a deploy they do nothing for us. Compose recreates both replicas together, so there is a short outage. R2 covers losing one process, not a rolling update, and the report says Kubernetes would add rolling updates. Migrations run on start under an advisory lock, so two replicas never apply one migration twice. A rolling update would need expand/contract migrations, because the old replica must keep working against the new schema. Today we have one migration, so it hasn't bitten. A rolling deploy with Compose would be `docker compose up -d --no-deps places-1`, waiting for healthy, then the same for `places-2`. One small inconsistency: ADR-0013 says `up -d` while the script uses `--build`.
**Evidence:** `scripts/deploy.sh:43`; `src/db/migrate.ts:13-33`; `report/6-resilience.md:46`; `report/4c-integration.md:105`; `docs/adr/0013-integration-deployment.md:30`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Recreate the replicas one at a time in `deploy.sh`, waiting for healthy. Add `--build` to ADR-0013:30.

### Q39. Version skew between environments
**Question:** ADR-0003's experiments ran on PostgreSQL 18, while CI and Compose run 17. You test against RabbitMQ 4 locally, but production is Amazon MQ 3.13. Name one behaviour that differs between RabbitMQ 3.13 and 4 that could bite your topology.
**Answer:** RabbitMQ 4.0 removed classic mirrored queues, made classic queue storage version 2 the only one, and gave quorum queues a default delivery limit of 20. On 3.13, a quorum queue redelivers a poison message without limit unless `x-delivery-limit` is set. Our topology avoids all three: durable classic queues, a direct DLX and a topic exchange behave the same on both. And the production scenario passed end to end on Amazon MQ 3.13 on 16 December. If we adopt `x-delivery-limit` for Q15, we must set it explicitly rather than rely on 4.x defaults. On PostgreSQL, everything we use (`btree_gist`, `range_agg`, `datemultirange`) exists since version 14. CI runs the same engine version, 17, as production.
**Evidence:** `docs/adr/0003-postgres-exclusion-constraint.md:12`; `docker-compose.yml:46,63`; `docs/adr/0009-rabbitmq-shared-broker.md:3`; `src/messaging/rabbitmq.ts:122-134`; `report/4c-integration.md:56,125`.
**Status:** SOLID
**Fix if conceded:** —

### Q40. The failed CI run [GOTCHA]
**Question:** The failed run you will show failed on `expect('ci-gate-before-fix').toBe('ci-gate-green')`, a test you wrote to fail. Has the gate ever stopped a real defect? Show me one.
**Answer:** Not one we can cite. The report says so: we read all eight failed runs. Two are the staged assertion. Six on 15 December failed in tests that drive Docker on the runner, and we can't tell runner flakiness from code. Most real defects were caught locally, or by reviewers before a push, so the gate's record is thin. The staged run proves the gate blocks, which is what I7 asks for. It doesn't prove the gate's value. The CI image is also built and never started. A smoke step that runs the container against a PostgreSQL service and curls `/health/ready` would catch a broken entrypoint or a migration path, which `docker build` alone does not.
**Evidence:** `report/4c-integration.md:133`; `.github/workflows/ci.yml:41-46`; `tests/prod-stack.test.ts:28,93`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Add a CI smoke step: run the built image with a Postgres service and `curl /health/ready`.

---

## J. Testing strategy

### Q41. The NFR measures were never run [GOTCHA]
**Question:** NFR-1 defines a 10-minute load test at 20 rps over 1,000 Venues. NFR-3 says 50 concurrent requests and exactly one success. NFR-4 says stop Places right after the commit. Show me those tests.
**Answer:** NFR-1 was never run: there is no k6 or autocannon script in the repo. NFR-3 is tested with 2 concurrent requests, not 50. The mechanism is the same, the database constraint, so 50 adds confidence but no new logic. NFR-4 is covered in spirit by the relay's outage test: committed rows survive and flush after the broker returns. Nothing kills the process between commit and publish. NFR-5 is tested as written. So the report defines acceptance measures, and we executed some of them only partly, which we should state in the report rather than imply. The quickest fixes: change the concurrency test's 2 to 50 in a loop, and add a k6 script with a 20 rps profile.
**Evidence:** `report/1-application-requirements.md:384,391,397`; `tests/bookings.test.ts:216-241`; `tests/messaging-outbox-relay.integration.test.ts:259`; no load script under `scripts/` or `tests/`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Raise the concurrency test to 50 requests (one `201`, 49 `409`), and add a short k6 script. Or mark the NFR-1 measure as not yet run.

### Q42. No test touches a real broker
**Question:** Your messaging "integration" tests use `FakeChannel` and `FakeConnection`, and the relay test uses a fake publisher. Which test proves that the envelope you publish is what G3's consumer parses, or that the DLX binding works on a real RabbitMQ?
**Answer:** None in CI. The integration tests use a real PostgreSQL container, but the broker side is faked. What proves the contract today is the live production scenario: Billing created and then cancelled the charge for our Booking on 16 December, and G2 confirmed the *Booking cancelled* envelope in writing. The DLX binding is exercised on the local stack and in the demo, not in a test. The fix is a Testcontainers RabbitMQ in the integration tests, publishing a malformed *Event cancelled* and asserting it lands in `g5.event-cancelled.dlq`. For the contract, a shared JSON Schema that G3's tests validate against would be the lightweight version of consumer-driven contracts.
**Evidence:** `tests/messaging-event-cancelled-consumer.integration.test.ts:24,78`; `tests/messaging-outbox-relay.integration.test.ts:63-68`; `report/4c-integration.md:56`; `docs/adr/0009-rabbitmq-shared-broker.md:18`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Add `@testcontainers/rabbitmq` with one test for publish plus confirm and one for routing to the DLQ.

### Q43. What the 91 % coverage measures
**Question:** About 1,100 test lines check `scripts/demo.sh`, and others assert the text of `ci.yml` and Compose files. How much of your coverage is about the product, and which critical path is still untested? For example, does any test exercise Nginx failover?
**Answer:** All of it is about the product. Coverage includes only `src/**/*.ts`, so the demo-script and configuration tests add nothing to the 91 % figure. They exist to keep the runbook and the configuration from drifting, not to raise the number. The critical paths still untested are Nginx failover, the broker itself (Q42) and load (Q41). R2 is verified only by the live demo. The infra test only checks that `nginx.conf` contains the right directives, and its name wrongly says "active health failover". Coverage tells us which lines ran, not that two replicas survive a kill. A Compose-based test that kills one replica under a request loop would close that.
**Evidence:** `vitest.config.ts:6-9`; `report/4c-integration.md:129`; `tests/demo.test.ts` (1,120 lines); `tests/infra.test.ts:32-39`.
**Status:** REBUT (partial: the script and configuration tests don't count toward coverage; failover is untested)
**Fix if conceded:** —

---

## K. Integration with the other groups

### Q44. A peer is down during the demo
**Question:** Your scenario depends on G4's Gateway, G4's Amazon MQ, G2's EC2, G3's EC2 and G1 on Render's free tier. Render spins down after inactivity and takes tens of seconds to wake, while your Ratings fetch times out after 3 s. If G2's EC2 is down at 14:45, what do you show for G1 and I6, and what does Places itself do?
**Answer:** Places keeps working. Searches and Venue reads come from our own database. If Reviews is cold, the 3 s fetch times out and every Venue keeps its cached Rating until a refresh succeeds. Our runbook warms Render before the slot. If G2 is down, nobody sends us Booking requests, and our messages wait in G2's queue on the broker. For I6 we fall back to the local `event` step, which plays G2 by publishing *Event cancelled* to our queue. It's supplementary evidence. We'd also show the 16 December production run and that morning's `demo-smoke.yml` result. For G1 we'd say plainly that the live scenario can't run with a peer down, and show the recorded pass.
**Evidence:** `src/workers/refresh-ratings.ts:7,79-101`; `docs/demo-runbook.md:30-39`; `report/4c-integration.md:56-58,82`.
**Status:** SOLID
**Fix if conceded:** —

### Q45. G1 in the scenario
**Question:** Step 9 checks the cached Rating only "when a rated Venue in Group 1 also exists in Places". In the run on 16 December, did it? If not, where is G1 in your end-to-end scenario?
**Answer:** The 16 December record doesn't claim it, so I won't either. If no rated Venue exists in both, the step prints "no rated Venue present in Places yet" and passes. Then G1 appears only as a `200` from `GET /ratings/venues` through the Gateway, which proves G1 is live and routed, not that Places consumed its Rating. That's a weak G1 link. The fix before the demo: submit one Venue in production, review it at G1 so it has a Rating, wait for one refresh, and run the scenario with `DEMO_RATED_VENUE_ID` set. The step then fails unless Places returns the same Rating G1 does.
**Evidence:** `report/4c-integration.md:27,56`; `scripts/demo.sh:550-573`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Seed a rated Venue in production and set `DEMO_RATED_VENUE_ID` for the demo run.

### Q46. The integrated Compose
**Question:** G3 (integrated deployment) relies on G4's `compose.integration.yaml` pinning your commit. Is your PR to G4 that bumps the pin to the Delivery 2 tag merged? If G4 never merges it, what does the integrated stack run?
**Answer:** Our PR to G4 is merged: group4 PR #59, "bump Group 5 Places and set REVIEWS_URL", on 15 December. It pins `a06593a`, not a Delivery 2 tag, because that tag doesn't exist yet. Between `a06593a` and today's `main`, nothing in `src/` or `migrations/` changed, so the integrated stack runs exactly the service code we're presenting. The report's phrase "to our Delivery 2 tag" is therefore one step ahead. Once we cut `delivery-2`, we'll open a one-line PR to move the pin, and we'll correct the sentence if G4 doesn't merge in time.
**Evidence:** `report/4c-integration.md:64`; group4 [integration/g5.yaml](https://github.com/FEUP-DevOps-26-27/group4/blob/main/integration/g5.yaml) (pin `a06593a`); group4 PR #59 (merged 2026-12-15); `git diff --stat a06593a origin/main -- src migrations` (empty).
**Status:** SOLID
**Fix if conceded:** — (Action: after tagging, open a PR bumping the pin to `delivery-2`.)

---

## L. Project management on GitHub

### Q47. Share of changes through pull requests [GOTCHA]
**Question:** On `main`, 23 of 105 first-parent commits are not merges. A few are squash merges with a PR number, but many are direct pushes such as `docs(adr): ...` and `Record ...`, some after the ruleset existed. What share of changes reached `main` through a PR, and how were direct pushes possible under the ruleset?
**Answer:** The count of 82 out of 105 leaves out the squash merges. Of the 23 non-merge commits, five carry a PR number: #57, #108, #110, #51 and #14. That makes 86 or 87 of 105, about 82 %, depending on whether you count #14. Our own conservative count in the rubric record was 78 of 98 at `dcd3033`. The seven PR merges since bring it to 85 of 105, 81 %, so above 80 % either way. Delivery 2 alone is 85 %. None of the direct pushes came after the ruleset. GitHub records the ruleset as created at 21:13 UTC on 15 December, and the last direct push, `24b5bf1`, was at 16:24 UTC that day. Before the ruleset, records of group replies went to `main` by a written rule. The ruleset now forbids that, so we must update that rule.
**Evidence:** `git log --first-parent --no-merges origin/main` (315641c #57, 846031b #108, 50a9107 #110, f69edd9 #51, 82acb8b #14); `gh api repos/Alef-Keuffer/feup.devops.places/rulesets/29625317` (`created_at` 2026-12-15T21:13:18Z, no bypass actors); `docs/grilling/2026-12-15-rubric-traceability.md:45-52`; `docs/agents/group-replies.md:12`.
**Status:** REBUT (professor wrong)
**Fix if conceded:** — (Housekeeping: change `docs/agents/group-replies.md:12` to require a PR, matching the ruleset.)

### Q48. Who built what [GOTCHA]
**Question:** On `main`, roughly 305 commits are Alef's, about 24 Afonso's and about 21 Daniella's, while Sergio and Al Mahmud have 1 commit each. Some merges under Daniella's name carry Alef's GitHub noreply address, and about 450 branch commits are authored by "T3 Code". Sergio, Al Mahmud: which part of the system did you build, and explain it to me now.
**Answer:** The numbers are right, and the contribution is uneven. Every member has commits, which the rubric requires, but authorship is concentrated. Al Mahmud's commit, `d9b3f65`, hardened Venue validation. Blank text and unknown nested properties now answer `400`, through `NonBlankText` and `z.strictObject` in `src/venues/schemas.ts`, and he should explain why a strict schema matters at a trust boundary. Sergio's commit, `cb6fdd1`, drafted the Delivery 2 resilience, observability and security sections. He should walk through R1's outbox and O2's correlation id from the report. The merges under Daniella's name carry Alef's noreply address, for example `d548ff7`, the merge of PR #94. Whoever made those merges should explain how before the demo; I won't guess here. The "T3 Code" author on branch commits is the AI coding tool we used, and we should say so openly. We won't claim more than the history shows.
**Evidence:** `git shortlog -sne origin/main`; `git log --all --author="Sergio\|almahmud"` (`cb6fdd1`, `d9b3f65`); `src/venues/schemas.ts:28-49`; `docs/demo-runbook.md:157-171` (two backup speakers still "TBD"); `report/pandoc.yaml:28-33`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Talk track: prepare Sergio and Al Mahmud on their own commits, and fill the runbook's TBD backup speakers.

---

## M. Scalability and failure scenarios

### Q49. Scaling to 10 times the load
**Question:** Take 10,000 Venues at 200 rps. Your replicas have hard-coded `container_name`s, Nginx lists two servers by name, both replicas poll `SELECT count(*) FROM outbox WHERE sent_at IS NULL` every second on an unindexed, never-purged table, and search is unpaged. Rank what breaks first.
**Answer:** First is unpaged search. At 10,000 Venues every search returns megabytes, and the date filter runs a `range_agg` subquery per Venue, so NFR-1's 2 seconds goes first. Second is connections: `pg.Pool` defaults to 10 per replica, and the leader pins one for its advisory lock. Third is the outbox. Both replicas run a sequential `count(*)` every second on a table that only grows. Bookings are rare compared with searches, so it degrades slowly, but it never stops growing. Fourth, we can't simply add replicas: `container_name` blocks `--scale`, and Nginx names two servers. The fixes, in order: paging, a pool size setting, a partial index `ON outbox (seq) WHERE sent_at IS NULL` plus purging sent rows (after Q19's `cancelled_at`), and Compose `deploy.replicas` with Nginx resolving the service name.
**Evidence:** `src/venues/repository.ts:140-175`; `src/db/pool.ts:5`; `src/messaging/outbox-relay.ts:286-289,303-305`; `migrations/001_initial_schema.sql:45-53`; `docker-compose.yml:102-110`; `nginx/nginx.conf:8-16`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** A partial index `CREATE INDEX ON outbox (seq) WHERE sent_at IS NULL` (cheap now). Talk track for the rest.

### Q50. Single points of failure
**Question:** List every single point of failure in production, from DNS (sslip.io) to the disk. If the EC2 volume dies tonight, what do you lose and how do you recover? Is there any backup of `postgres_data`?
**Answer:** From the outside in: sslip.io for name resolution, and Let's Encrypt for renewals. Then the one EC2 instance, one Caddy, one Nginx and one PostgreSQL on one EBS volume. Beyond our host, G4's single-instance Amazon MQ and G4's Gateway. R2 covers only losing one Places process, and the report says PostgreSQL and the broker are single points. There is no backup of `postgres_data`. If the volume dies, we lose every Venue, Booking and outbox row, including unsent messages. Recovery is a new instance, `deploy.sh`, and an empty database. Venue Managers would resubmit, and Bookings would have to be rebuilt from Billing's charges and G2's Events. The cheapest fixes are a nightly `pg_dump` to S3, or EBS snapshots through Data Lifecycle Manager. Beyond that: a managed database such as RDS Multi-AZ, and our own domain instead of sslip.io.
**Evidence:** `report/6-resilience.md:50`; `report/4c-integration.md:99,105`; `docker-compose.prod.yml:17-42`; `docker-compose.yml:54-55`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** A nightly EBS snapshot policy, or a `pg_dump` cron to S3 on the EC2 host.

---

## Gaps to fix before the presentation

Ranked by how likely each is to fail a pass/fail rubric item or cost credibility live. Items 1 to 5 touch rubric wording ("behaves as the report says", "matches the security design").

| Rank | Q | Gap | Suggested fix | Where |
|---|---|---|---|---|
| 1 | Q33 | Report says an unknown `X-Service-Name` gets `401`; code and test give `403`. I3 requires codes that match the report. | Drop "allowed" in `4a:52` and `4a:82`: a missing header is `401`, an unknown or disallowed name is `403`. | Report |
| 2 | Q24, Q26 | Report and ADR-0012 claim readiness `503` makes Nginx drop replicas; nothing reads readiness at runtime. R2 requires that the system "behaves as the report says". | Rewrite `6-resilience.md:22,41-42` and ADR-0012:29: readiness gates Nginx's start, and runtime failover is passive. Rename the `infra.test.ts:32` test. | Report and ADR |
| 3 | Q3 | Figure 1's caption says "as deployed", but it has no Caddy or allowlist, and no single stack matches it. | Recaption it as the logical view and point to "Production topology", or add a Caddy node. | Report |
| 4 | Q45 | G1 step 9 may pass without checking that Places cached G1's Rating. | Seed a rated Venue in production, and run with `DEMO_RATED_VENUE_ID`. | Demo setup |
| 5 | Q35 | Report says "`jose` keeps the keys it has fetched"; after 10 min of JWKS outage every user fails, and network errors give `500`. | `cacheMaxAge: Infinity` on `createRemoteJWKSet`, map fetch errors to `401`/`503`, and fix row `8-security.md:79`. | Code and report |
| 6 | Q6, Q17 | Stale ADR claims: `SKIP LOCKED` (ADR-0010) and "no separate message id" (ADR-0004, `4b:159`). | One-line amendments to each. | ADR and report |
| 7 | Q13 | Single-leader "messages leave in order" implies ordering that two Billing queues don't keep. | Narrow `6-resilience.md:43` and `4b:153`; cite ADR-0004's cancel-before-confirm tolerance. | Report |
| 8 | Q48 | Two members have one commit each; the runbook's backup speakers are still "TBD". | Prepare Sergio (`cb6fdd1`) and Al Mahmud (`d9b3f65`) on their own work; fill the runbook map. | Talk track |
| 9 | Q34 | G3's host can act as Events and book with any `promoterId`. | A Caddy matcher limiting `13.53.98.231` to `GET /venues/*`. | Caddyfile |
| 10 | Q36 | "Checked under a row lock" overstates the Booking operations. | Reword `8-security.md:75`. | Report |
| 11 | Q16 | A missing `events` exchange stops all publishing to Billing. | Check and bind `events` on the consumer channel only. | Code |
| 12 | Q15 | Hot requeue loop on any database error; no delivery limit. | Quorum queue with `x-delivery-limit`, or a retry counter with a delay. | Code |
| 13 | Q14 | A poison outbox row blocks every later message, with no alert. | An `attempts` column and a parked state; alert on pending greater than 0. | Code |
| 14 | Q22 | *Event cancelled* before a Booking commits leaves an orphan Booking. | A `cancelled_event` tombstone checked by `createBooking`. | Code |
| 15 | Q23 | No maximum Booking length or availability window. | `.refine` to at most 365 days, answering `400`. | Code |
| 16 | Q21 | An empty or bad Reviews answer wipes or corrupts every Rating. | Bound `average`, and skip clearing on an empty answer. | Code |
| 17 | Q25 | Nginx resolves upstreams once and fails to start if a replica is down. | `resolver 127.0.0.11` plus `zone` and `resolve` on upstream servers. | nginx.conf |
| 18 | Q41 | NFR-1, NFR-3 (50 requests) and NFR-4 measures not executed as written. | Raise the concurrency test to 50, or state in the report which measures ran. | Test and report |
| 19 | Q40 | Failed gate is staged; CI never starts the image. | A CI smoke step running the image against Postgres. | CI |
| 20 | Q46 | Report says the G4 pin is the Delivery 2 tag; it is `a06593a`, with identical `src/`. | After tagging, a one-line PR to group4 [integration/g5.yaml](https://github.com/FEUP-DevOps-26-27/group4/blob/main/integration/g5.yaml). | Peer PR |
| 21 | Q30 | 500 logs carry no message or stack. | Log `{ err }` through Pino's serializer in `problemHandler`. | Code |
| 22 | Q27 | Leader failover after a silent partition waits for TCP keepalive (about 2 h). | `keepAlive: true` on the pool; scope "immediate" in ADR-0012. | Code and ADR |
| 23 | Q26 | 10 s drain plus 5 s confirm can exceed `stop_grace_period: 15s`. | Raise it to 25s. | Compose |
| 24 | Q9, Q12, Q11 | Spec doesn't model two listeners; no versioning plan; no paging, ETag or idempotency key. | Two `servers` entries; talk track on dual publishing and the order of the API fixes. | Spec and talk track |
| 25 | Q18, Q19, Q37, Q38, Q42, Q49, Q50 | No `mandatory`; hard delete; plain-text secrets and no quotas; downtime on deploy; no real-broker test; scaling limits; no backups. | Talk track now. Cheapest code wins: an outbox partial index and a nightly EBS snapshot. | Talk track |
| 26 | Q7, Q31, Q29 | Roles granted on request; production unobserved; 4xx line mixes 409. | Talk track. Have the `docker logs \| grep <id>` command ready on EC2. | Talk track |
| 27 | Q47 (housekeeping) | `docs/agents/group-replies.md:12` still says records go straight to `main`, which the ruleset now forbids. | Change it to require a PR. | Docs |

# Part 2: follow-up questions


## F1 (follows Q24). R2 lists "probes" as a mechanism that does nothing at runtime
**Follow-up:** You concede that nothing reads `/health/ready` while the system runs, yet your R2 table names "probes" as one of five mechanisms, and the rubric fails an item when the system does not behave as the report says. Kill `places-1`, then run `docker compose restart nginx` in front of me. Does Places stay up? If not, which part of R2's claim survives?
**Answer (what happens live):** No, Places goes down, and we should say so before running it. Docker's embedded DNS answers only for running containers. When Nginx restarts, it resolves `places-1` while loading its config, fails with `host not found in upstream "places-1:3000"`, and exits. `restart: unless-stopped` then loops it. It recovers only after `docker start places-1` and another Nginx restart. That is Q25's static resolution, and it is a second failure on top of R2's one: R2 claims to survive the loss of one replica, not a proxy restart during that loss. On the probes, I'd separate two sentences. R2's "Probes" bullet claims only that the Compose healthcheck runs every 5 s and that Nginx starts once both replicas are healthy. That is true, and the demo shows it. The false sentence is R1's "Answering 503 would make Nginx drop both replicas", plus ADR-0012:29. What survives of R2 is exactly what the demo shows: kill or stop one replica, and every request still answers `200` through passive failover, leader handover and redelivery.
**What to do live:** Say: "This takes Places down, because Nginx resolves upstream names only at startup. Here is why, and here is the fix." Then run it, show the `host not found` line with `docker compose logs nginx`, and recover with `docker start places-1 && docker compose restart nginx`. Better still, apply the resolver fix before the demo (below) and rehearse the same command so it survives.
**Evidence:** `report/6-resilience.md:22,41`; `docs/adr/0012-resilience-ha-and-log-aggregation.md:29`; `nginx/nginx.conf:8-16`; `docker-compose.yml:112-124`.
**Status:** CONCEDE (real gap; the R2 "Probes" bullet itself is accurate, the overclaim is in R1 and ADR-0012)
**Fix if conceded:** In `nginx.conf`, add `resolver 127.0.0.11 valid=5s;`, a `zone <name> 64k;` in each upstream, and `resolve` on each `server` line (supported in open-source `nginx:1.27` from 1.27.3), then rehearse the F1 sequence. Fix the R1 bullet and ADR-0012:29 wording.

## F2 (follows Q33). Which answer do we grade, the report or the system?
**Follow-up:** For I3 I will send `X-Service-Name: reviews` to `:8081/bookings`. Your report promises `401`, and your code returns `403`. If you fix the report before the 21st, which document defines "unauthenticated" for an unknown internal caller? Why is a caller you cannot identify "authenticated but forbidden"?
**Answer:** You're right on the semantics, and the report and `openapi.yaml` have it right while the code has it wrong. `X-Service-Name` is not a credential, only a claim, and Places trusts it only for the two names it knows. A name it doesn't know identifies no one, so the request lacks valid authentication: that is `401`. `403` fits a caller we have identified who isn't allowed the operation: `tickets` on `/bookings`, or a Bearer user on `/bookings`. So we will fix the code, not the report: an unknown name gives `401`, a known name on a disallowed operation stays `403`, and the test that asserts `403` for `reviews` changes. The design document, the report plus `openapi.yaml`, stays the definition. A second detail: RFC 9110 requires `WWW-Authenticate` on every `401`, and we send none. That fix goes in the same change. If the change doesn't land before the 21st, we'll say live that `reviews` gets `403` and explain why that's the bug.
**Evidence:** `report/4a-service-apis-rest.md:52,82`; `openapi.yaml:32-33`; `src/auth/index.ts:105-116`; `tests/app.test.ts:145-148`; `grep -ri WWW-Authenticate src` finds nothing.
**Status:** CONCEDE (real gap)
**Fix if conceded:** In `requireService`, throw `UnauthorizedError` when the name is not one of `events`/`tickets`, and `ForbiddenError` when the name is known but not allowed. Update `tests/app.test.ts:145`. Add `WWW-Authenticate` to `401` responses.

## F3 (follows Q41). Your decisions rest on a number you never measured
**Follow-up:** ADR-0005, ADR-0002 and Q11 all reject alternatives because they "put the 2-second p95 of NFR-1 at risk". You never ran NFR-1. Run 20 rps of `GET /venues?from=...&to=...&days=3` against 1,000 seeded Venues now. What is your p95? If you don't know, how do you know your own one-service design meets it?
**Answer:** I don't know the p95, and I won't make one up. We have no measurement. Those ADR arguments are comparative, not absolute. Each rejected option adds work to the same request: a network call to Reviews per search, or a second service merged in memory. Our design answers the search with one indexed SQL query, so whatever our p95 is, the rejected designs are slower. That much is reasoning, not evidence. Whether our own query meets 2 seconds at 1,000 Venues with 50 Bookings each, which is 50,000 Bookings and a `range_agg` per Venue, is unproven. The GiST index from the exclusion constraint serves the per-Venue lookup, so we expect it to be comfortable, but "expect" is all we can say. If you want it now, we can seed and run a load test on the local stack, but we have no script in the repo, so it would be improvised.
**Evidence:** `report/1-application-requirements.md:384`; `docs/adr/0002-cached-venue-rating.md:7`; `docs/adr/0005-places-is-one-service.md:13`; `src/venues/repository.ts:140-175`; `migrations/001_initial_schema.sql:40`; no load script under `scripts/` or `tests/`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Before the 21st, add a seed script (1,000 Venues, 50 Bookings each) and a k6 or autocannon run at 20 rps for 10 minutes. Record the p95 in the report beside NFR-1, or reword the ADRs to "expected to" until it's measured.

## F4 (follows Q16). Did this coupling already happen?
**Follow-up:** G2's blocker B12, which ADR-0009 cites, was about the `events` exchange and your `g5-places` permissions. While `checkExchange('events')` or the bind failed against Amazon MQ, was a single *Booking confirmed* published to Billing? If not, R1 protects against a broker outage but not against a peer's topology change. Why was that failure mode missing from the report?
**Answer:** It happened in G2's local integrated stack, not in our production. B12 was G2's report that Places, then at `846031b`, declared `events` and unprefixed `places.*` names, which `g5-places` may not do. G2 worked around it by running Places as `dcn_admin`, so in their stack the connection succeeded. Our probe on 14 December found the permission problem, issue #115 fixed it, and our production on EC2 was deployed after that fix (ADR-0013, 15 December). So no production Booking was stuck behind it. Had it hit us, the outbox would have kept every message, and Billing would have got them late, not never. Your conclusion still stands: R1 covers a broker outage, and a peer's topology change blocks our publisher in the same way. We hit that class of failure as a deployment blocker and fixed the trigger, permissions, but not the coupling. The report's R1 failure model says only "RabbitMQ is down", and it should name this as a limit.
**Evidence:** `docs/adr/0009-rabbitmq-shared-broker.md:19-20`; `docs/grilling/2026-12-15-integration-and-demo.md:26,98`; `docs/groups/2026-12-15-g2-to-g5.md:9`; `docs/adr/0013-integration-deployment.md:24-30`; `src/messaging/rabbitmq.ts:115-123,447`; `report/6-resilience.md:8`.
**Status:** CONCEDE (real gap; partial rebut: not observed in production, and the outbox delays rather than loses)
**Fix if conceded:** Add to R1's limits: "a missing or forbidden `events` exchange blocks publishing; messages wait in the outbox". The code fix is Q16's: check and bind `events` on the consumer channel only.

## F5 (follows Q13). Then why have a leader at all?
**Follow-up:** You now say the single leader buys "fewer duplicates and a predictable gauge". Two replicas with `SELECT ... FOR UPDATE SKIP LOCKED` would publish without duplicates, with no advisory lock, no pinned connection and no two-hour failover after a partition (Q27). Defend the leader election against that design in one sentence, without mentioning order.
**Answer:** One sentence: the leader publishes outside any transaction and needs no per-row state, whereas `SKIP LOCKED` must either hold each row's lock in an open transaction across a broker confirm that may take up to 5 seconds, or add a claim column with a lease and expiry. That is more moving parts for a load at which one publisher is idle almost all the time. I'd concede one thing. Under a silent partition, `SKIP LOCKED` degrades better: the frozen replica's locked rows wait for keepalive, but the other replica keeps publishing every other row, while our leader stalls everything. And neither design gives "no duplicates": a publish confirmed before the row is updated is still re-sent after a crash. That trade-off was not written down anywhere, and ADR-0010 even names `SKIP LOCKED` as what we use (Q6).
**Evidence:** `src/messaging/outbox-relay.ts:197-247,323-370`; `src/messaging/rabbitmq.ts:27` (5 s confirm); `docs/adr/0010-typescript-node-postgres-sql.md:10`.
**Status:** SOLID (defensible trade-off, with the partition advantage of `SKIP LOCKED` conceded)
**Fix if conceded:** — (Record the leader-against-`SKIP LOCKED` trade-off in ADR-0012 when fixing ADR-0010's line.)

## F6 (follows Q22). The saga you didn't name
**Follow-up:** A3 asks you to explain every operation that changes data in more than one service. Cancelling an Event changes G2, then Places, then Billing, by choreography. Name it as a saga, list its steps and their compensations, and tell me which step has no compensation. Your answer to Q22 shows a Booking can outlive its cancelled Event. Where does the report discuss that anomaly?
**Answer:** It is a choreography saga. The steps:
1. G2 cancels the Event in its own transaction and publishes *Event cancelled*.
2. Places deletes the Booking and writes *Booking cancelled* to its outbox in one transaction.
3. Billing cancels the unpaid venue charge.

The Venue Manager's cancellation runs the same saga in reverse: Places, then G2 and Billing, then G2's *Event cancelled* back to Places as a no-op. None of the steps has a compensation, because every step is itself a cancellation, and cancellations only go forward. The step that truly can't be undone is Places': once a Booking is deleted, its days can be taken. Billing's step has a hole for paid charges: G3 refunds nothing (ADR-0004). The report describes the messages and who reacts to them (4b, 4c steps 6 to 8). It never calls them a saga, and it nowhere discusses the race in which the Booking outlives its cancelled Event. "Saga" appears only once, for the rejected `deleteVenue` split. So A3's "any operation that changes data in more than one service is explained" is covered for the happy path and not for the anomaly.
**Evidence:** `report/4b-service-apis-messaging.md:50-56,125-135,164-168`; `report/4c-integration.md:20-26`; `report/3-services.md:17` (the only "saga"); `docs/adr/0004-billing-from-booking-confirmed.md:13`; `src/messaging/event-cancelled-consumer.ts:59-71`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Add a short "Cancellation sagas" paragraph to the report (steps, no compensations, the paid-bill hole, the Q22 race and its tombstone fix), and implement the `cancelled_event` tombstone if time allows.

## F7 (follows Q34). Why trust `promoterId` from the body at all?
**Follow-up:** G2 already forwards the Promoter's JWT to Tickets (G2 PR #81). Places could keep the `events` service rule and also require that token on `POST /bookings`, then check that `promoterId` equals its `sub`. That reopens nothing in your role matrix. Why was a design that lets any process on two EC2 hosts bill any Promoter acceptable for A5's "what can go wrong and what you did"?
**Answer:** Your variant is different from the option ADR-0011 rejected, and our stated reason doesn't cover it. We rejected replacing the service rule with per-user rules. Keeping the service rule and adding "the forwarded token's `sub` must equal `promoterId`" reopens nothing. The real reason was the one we gave for the per-caller key: it needs a change in G2's client five days before the deadline. G2's Booking client sends only `X-Service-Name: events`. So it was a time trade-off, not a reasoned rejection. The report says co-tenants on G2's and G3's hosts can call as `events` or `tickets`, but it doesn't spell out the consequence you named, billing any Promoter. Not every call to `/bookings` has a user behind it, so the check would apply to `POST /bookings` and to Rebookings, not to every `DELETE`.
**Evidence:** `docs/adr/0011-jwt-validation-and-venue-manager-role.md:25-27`; `report/8-security.md:59,73`; `src/bookings/schema.ts:4-11`; `src/bookings/repository.ts:166-170` (`promoterId` stored as sent).
**Status:** CONCEDE (real gap)
**Fix if conceded:** Add a threat row: "any process on G2's or G3's host can book and bill any Promoter; upgrade: require the forwarded JWT on `POST /bookings` with `sub === promoterId`". Restrict G3's address to `GET /venues/*` in Caddy now (Q34).

## F8 (follows Q35). Your I3 demo depends on G4 being up
**Follow-up:** Your local stack points `JWKS_URI` at G4's production Gateway. If G4's Gateway is unreachable during the demo, every request returns `500`, so the `401`/`403`/`201` sequence for I3 fails before the role check runs. What is your fallback? And is a token you signed yourself with `JWT_PUBLIC_KEY_PEM` still "a token issued by the Users service"?
**Answer (what happens live):** It depends on how G4 fails and on whether the cache is warm. If a replica fetched the JWKS less than 10 minutes earlier, the I3 sequence still works. After that, a refused connection gives `500` and a hang gives `401` after 5 seconds, for valid tokens too. The tokens themselves also come from G4: our `security` step logs in at G4's `POST /users/login`. So without G4 we have no fresh tokens either. Our fallback is the local key. Restart the local stack with `JWT_PUBLIC_KEY_PEM` set to a key pair we generate, which overrides `JWKS_URI` entirely. Then pass self-signed `client` and `venue-manager` tokens in `DEMO_WRONG_ROLE_TOKEN` and `DEMO_VENUE_MANAGER_TOKEN`. That's how the report says the steps were first run, and how the tests sign tokens. On your second question: no, a self-signed token is not "issued by the Users service". I3 doesn't require that, though; it asks for `401`, wrong role `403` and success, matching the design. The item that requires a Users-issued token is G2, through the Gateway, and that one has no fallback without G4. The runbook doesn't document this fallback yet.
**What to do live:** If `curl` to G4's `/.well-known/jwks.json` fails at T-30, switch to the local key before the slot, and say: "G4 is down. I3 runs on locally signed tokens, the same verification code with the key source swapped. G2 is shown from the 16 December record."
**Evidence:** `src/auth/index.ts:41-48,67-72`; `jose@6.3.1` `dist/webapi/jwks/remote.js:10-24,68`; `scripts/demo.sh:25-26,622-631,714`; `report/8-security.md:95`; `docs/project-grading-rubric.md:79` (I3); `docs/adr/0013-integration-deployment.md:8` (G2).
**Status:** CONCEDE (real gap; the fallback exists in code but isn't prepared)
**Fix if conceded:** Before the demo, generate a key pair, pre-sign two long-lived local tokens, and add a "G4 down" section to `docs/demo-runbook.md` with the `JWT_PUBLIC_KEY_PEM` restart. Code: `cacheMaxAge: Infinity` (Q35).

## F9 (follows Q45). G1 is currently a ping
**Follow-up:** Before the demo you promised to seed a rated Venue and set `DEMO_RATED_VENUE_ID`. Reviews on Render's free tier spins down, and your fetch times out after 3 s, so the first refresh after a cold start fails. How will you prove, live, that the Rating Places returns came from G1 through `refreshRatings` and not from a value you inserted? Which log line or `rating_stamped_at` value shows it?
**Answer:** There is no success log line today: `refreshRatings` logs only failures. A failed fetch logs `Failed to fetch Venue Ratings from Reviews`, and a successful one logs nothing. So the proof is the stamp. Places stores G1's own `stampedAt` for the Venue in `rating_stamped_at`. Live, we show G1's `GET /api/v1/ratings/venues` entry for the Venue, then `GET /venues/{id}` through the Gateway returning the same `rating`. Then, on the host, `SELECT rating_average, rating_stamped_at FROM venue WHERE id = ...` returns G1's exact `stampedAt` to the microsecond, a value we could only have copied from G1's answer. On the local stack, the Tempo trace of the refresh shows the outbound `GET` to Reviews, but tracing is off in production. On the cold start: we warm Render with a `curl` before the slot (runbook, T-60). If the first refresh still fails, restarting one replica triggers `runOnStart` instead of waiting five minutes. And a missing Rating would show as absent, never as a stale value we made up.
**Evidence:** `src/workers/refresh-ratings.ts:79-101,136-145,200-202` (failure logs only; stamp written from `item.stampedAt`; `runOnStart`); `src/venues/repository.ts:55-56`; `docs/demo-runbook.md:39`; `scripts/demo.sh:550-573`.
**Status:** CONCEDE (real gap: no positive evidence in the logs; the stamp is the proof)
**Fix if conceded:** Log at info "Refreshed Venue Ratings from Reviews" with `count` and the `Date` header in `refreshRatingsOnce`. Prepare the `psql` query on the EC2 host. Seed the rated Venue and set `DEMO_RATED_VENUE_ID`.

## F10 (follows Q48). Explain the code without the report
**Follow-up:** Al Mahmud, without notes: a `POST /venues` body has `"name": "  "` and an extra field `"rating": 5`. What status comes back, which line produces it, and how does `problemHandler` turn a `ZodError` into the response? Sergio, you drafted R1 and O2. Open `outbox-relay.ts` and show me where a row is marked sent, and why that happens after the confirm and not before. And who reviewed the roughly 450 commits authored by "T3 Code"?
**Answer:** Talk-track guidance for each member to prepare. Nobody else answers for them.

**Al Mahmud should be able to say, unaided:**
- The request needs a `venue-manager` token first, because `requireRole` runs before the body is read (`src/venues/routes.ts:67`).
- `VenueSubmission.parse(req.body)` at `src/venues/routes.ts:68` throws a `ZodError` with two issues:
  - `name` fails `NonBlankText`, which is `z.string().trim().min(1)` with "Expected text that is not blank" (`src/venues/schemas.ts:29,39`).
  - `rating` fails `z.strictObject`, which rejects unknown keys (`schemas.ts:52`). His commit `d9b3f65` added both.
- Express 5 forwards the thrown error from the async handler to `problemHandler`. `toProblem` maps `z.ZodError` to `blank(400, z.prettifyError(error))` (`src/errors.ts:25`).
- The response is `400`, `application/problem+json`, `{ type: "about:blank", title: "Bad Request", status: 400, detail: <both issues> }` (`errors.ts:58-61`).
- Why it matters: strict schemas at a trust boundary stop clients from smuggling fields like `rating`, which only Reviews may set.
- Rehearse by running the request against the local stack once.

**Sergio should be able to show:**
- The publish is `this.publisher.publishConfirmed(...)` at `src/messaging/outbox-relay.ts:346-352`, which awaits the broker's confirm, with a 5 s timeout.
- The row is marked sent only afterwards: `UPDATE outbox SET sent_at = NOW() WHERE seq = $1 AND sent_at IS NULL` at `:365-370`.
- Why the order matters:
  - Marking before the confirm makes delivery at-most-once. A failed publish or a crash would leave the row marked and the message lost, and Billing would never bill that Booking.
  - Marking after makes it at-least-once. The worst case is a crash between the confirm and the `UPDATE`, which re-sends a duplicate that consumers drop by type and `bookingId`.
- A failed publish `break`s the batch (`:353-363`), so the row is retried next tick.
- For O2, he should run the `demo-1` correlation-id search himself.

**On "T3 Code" (the whole team must answer the same way, honestly):**
- "T3 Code" is the AI coding tool the team used. Its commits were reviewed by whoever ran the session, mostly Alef, and gated by CI on every PR.
- Formal review was rare. GitHub shows 8 of 89 merged PRs with any review, and 80 merged by their own author. The ruleset requires zero approvals.
- Say that plainly. Don't claim peer review that didn't happen.

**Evidence:** `src/venues/routes.ts:67-71`; `src/venues/schemas.ts:28-52`; `src/errors.ts:23-25,44-61`; `src/messaging/outbox-relay.ts:346-370`; `git log --all --author=almahmud` (`d9b3f65`), `--author=Sergio` (`cb6fdd1`); `gh pr list --state merged` (8 of 89 reviewed, 80 self-merged); `docs/grilling/2026-12-15-rubric-traceability.md:54-57`.
**Status:** CONCEDE (real gap: individual ownership must be rehearsed, and review was mostly self-review)
**Fix if conceded:** Talk track: each of the two members rehearses the above against the running stack, and the team agrees one honest sentence on AI-authored code and review.

## F11 (follows Q40). A flaky required check
**Follow-up:** Six runs on 15 December failed because tests that drive Docker on the runner timed out after 5 s. Those tests are now in the job your ruleset requires before any merge. Is a required check that fails for reasons unrelated to the code a working gate, or a habit of re-running until green? How many of your green runs on `main` were re-runs?
**Answer:** None of our green runs on `main` were re-runs: GitHub shows `run_attempt` 1 for every one of the last 100 CI runs. On `main`, 48 runs succeeded and 1 failed (`7c33388`, 15 December). We didn't re-run the flaky tests until green. We fixed them the same day. `62e212e` runs `docker compose config` once in `beforeAll`, and `f094261` raises the timeout on the unreachable-Docker tests. Since 16:00 UTC on 15 December, 33 CI runs have had no failure. You're right that a required check which can fail for runner reasons is a weaker gate, and two days without failures doesn't prove the flakiness is gone. Tests that shell out to Docker belong in a separate, non-required job. We should also track flake rate rather than assume it's zero.
**Evidence:** `gh api repos/Alef-Keuffer/feup.devops.places/actions/workflows/ci.yml/runs?branch=main` (48 successes, 1 failure, 0 re-runs); `.../runs?per_page=100` (no `run_attempt` above 1; 33 runs since 2026-12-15T16:00Z, 0 failures); commits `62e212e`, `f094261`; `tests/prod-stack.test.ts:28`; `tests/demo.test.ts:170`.
**Status:** REBUT (partial: no re-runs, and the flake was fixed at the source; the structural point about Docker-driven tests in a required job stands)
**Fix if conceded:** — (Optional: move the Docker-driven tests to a separate non-required job.)

## F12 (follows Q7). Is the threat in your threat table?
**Follow-up:** You concede that a role granted on request vets no one. A5 asks what can go wrong with your security design and how you mitigate it. Show me the row in the threat table that says "any user who asks G4 gets `venue-manager`, and a submitted Venue is Listed at once". If it isn't there, why not, given ADR-0008 named exactly that risk?
**Answer:** It isn't there. The closest row is "A user without the role submitting Venues", and its "Left over" says "None", which is true for the role check and misleading for the risk. ADR-0008 recorded the risk ("someone could list a Venue that doesn't exist, or many of them") when roles were dropped. When ADR-0011 brought roles back, we treated the risk as solved by admin-assigned roles and didn't carry it into the threat table. G4's reply then showed roles are granted on request. That was an omission, not a decision. The row should say: any user who asks G4 gets `venue-manager`, their Venues are Listed at once, and they can flood search (Q37). Mitigations: Venue approval, out of scope, plus array limits and a per-account quota.
**Evidence:** `report/8-security.md:66-80` (row at `:76`); `docs/adr/0008-places-takes-only-the-user-id.md:19`; `docs/adr/0011-jwt-validation-and-venue-manager-role.md:5,23`; `docs/groups/2026-12-14-g4-to-g5.md:12,24`.
**Status:** CONCEDE (real gap)
**Fix if conceded:** Add that threat row to `report/8-security.md`, with "Left over: Venue approval out of scope; no quota".

## F13 (follows Q31). O1 in the stack that serves users
**Follow-up:** O1 says Prometheus scrapes every service. In production nothing scrapes your replicas, and during the live scenario you would diagnose by `grep` over `docker logs` on two containers. If the examiner asks for O1 against the production stack, what do you show? Why was Prometheus alone, about 100 MB, too heavy for 2 GB when Loki and Tempo were the costly parts?
**Answer:** Against production, we could show only the raw counters: `docker exec places-1 wget -qO- localhost:3001/metrics` on each replica, which has the request counter, error counter and histogram O1 asks for. No Prometheus scrapes them and no dashboard shows them, so O1 as the rubric defines it is not met in production. We scoped it to the local stack, and the report says so. On the capacity argument, you're right that it doesn't hold for Prometheus alone. ADR-0013 rejected "an observability stack" as one block, Prometheus, Loki, Tempo and Grafana together, and never weighed Prometheus by itself. The real reason was time. Prometheus, with the same `prometheus.yml` scraping `places-1:3001` and `places-2:3001`, would fit in 2 GB, though without Grafana the panels would be Prometheus' own graph page.
**Evidence:** `docs/adr/0013-integration-deployment.md:48`; `docker-compose.prod.yml:44-55`; `report/4c-integration.md:75,105`; `observability/prometheus/prometheus.yml`; `docs/project-grading-rubric.md:62` (O1).
**Status:** CONCEDE (real gap: the capacity rationale was never made for Prometheus alone)
**Fix if conceded:** Either take `prometheus` (and optionally `grafana`) out of the `local-only` profile in `docker-compose.prod.yml` and check memory on the `t3.small`, or reword ADR-0013:48 to say O1 is shown locally by choice, not because it wouldn't fit.

# Part 3: rebuttal verdicts and grades

Answers marked REBUT, and the partial rebuttals inside concessions.

| Q | Their claim | Verdict | Evidence |
|---|---|---|---|
| Q29 | The Error Rate panel already splits 4xx from 5xx, so a busy booking day raises only the 4xx line. | **Accepted in part.** The panel plots `sum by (replica, status_class)`, so 5xx has its own line. My point stands for the 4xx line and the metric: `409 days-taken` is counted as an "error" beside `401`/`403`, and no SLI separates expected conflicts. | `observability/grafana/dashboards/places-overview.json:102-107`; `src/metrics.ts:73-75` |
| Q43 | The demo-script and configuration tests add nothing to the 91 % coverage. | **Accepted.** Coverage includes only `src/**/*.ts`, so tests of `demo.sh`, `ci.yml` and the Compose files cannot raise the figure. My framing was wrong. The question that remains is that the critical paths (failover, a real broker, load) are untested, and they concede it. | `vitest.config.ts:6-9` |
| Q47 | About 82 % of changes reached `main` through a PR, and no direct push came after the ruleset. | **Accepted.** Five of the 23 non-merge first-parent commits carry a PR number (`315641c` #57, `846031b` #108, `50a9107` #110, `f69edd9` #51, `82acb8b` #14), so 87 of 105 (83 %) came through a PR. Counted over all 352 commits on `main`, the share is higher still. The ruleset was created at `2026-12-15T21:13:18Z` with no bypass actors, and the last direct push, `24b5bf1`, is at `2026-12-15T16:24:17Z`. I withdraw "some after the ruleset existed". The margin over 80 % is thin and depends on the counting rule, so they should bring the number. | `gh api .../rulesets/29625317` (`created_at`, `bypass_actors: []`); `git log -1 --format=%cI 24b5bf1` |
| Q23 (partial) | `findTakenDays` clamps `generate_series` to the requested window, so a two-week check returns at most 14 days. | **Accepted.** `greatest(lower(days), $2)` and `least(upper(days) - 1, $3)` bound the expansion to the window. My "millions of strings" holds only for a caller that also asks for a huge window, which `AvailabilityQuery` allows (no maximum). The unbounded Booking length stands. | `src/venues/repository.ts:194`; `src/venues/schemas.ts:66-69` |
| Q26 (partial) | The pool does not close under in-flight *Event cancelled* deliveries. | **Accepted.** `stop()` drains HTTP, then the workers, then `eventCancelledConsumer.stop()`, which awaits every in-flight delivery, then the relay and the broker, and only then `pool.end()`. The rest of Q26 stands, by their own concession: the readiness flip is inert, and 15 s can be exceeded. | `src/server.ts:155-184`; `src/messaging/event-cancelled-consumer.ts:240-246` |
| Q35 (self-correction) | A JWKS network failure gives `500`, not `401`, and the cache expires after 10 min even on a warm replica. | **Accepted, and it is worse than my question implied.** In `jose`, `getKey` reloads whenever the cache is older than `cacheMaxAge` (default 600000 ms). A fetch error other than a timeout is rethrown raw, which is not a `JOSEError`, so `authenticate` rethrows it and the error handler answers `500`. I checked this on `jose` 6.2.1's source, not on the 6.3.1 in the lockfile. The report's threat row "`jose` keeps the keys it has fetched" is therefore wrong. | `jose/dist/webapi/jwks/remote.js:74,100-111,139-141`; `src/auth/index.ts:67-72`; `report/8-security.md:79`; `package-lock.json:4257-4258` |
| Q46 (claim of fact) | Group 4's PR #59 is merged, and the pin `a06593a` has the same `src/` as `main`. | **Accepted.** PR #59 shows `MERGED` at `2026-12-15T16:11:05Z`, and `git diff --stat a06593a origin/main -- src migrations` is empty. The report sentence "to our Delivery 2 tag" is still ahead of the facts. | `gh pr view 59 --repo FEUP-DevOps-26-27/group4`; `git diff` |

---


## Grades for the 50 answers

A: correct, precise and defensible. B: honest concession with a sound fix, or good with a minor gap. C: the concession exposes a weakness that threatens a rubric item, or the answer stays vague. D: wrong or evasive. No answer earned a D. The answers are candid throughout, but several concessions are rubric risks rather than talking points.

| Q | Grade | Note |
|---|---|---|
| 1 | A | NFR-2, the delete race and the single query; separates the organisational argument from the technical one. |
| 2 | A | Clear source of truth and Rebooking; admits there is no reconciliation. |
| 3 | B | Concedes "as deployed" overclaims; practical fix. |
| 4 | A | Concrete properties and an honest loss (replay). |
| 5 | A | Locks and the constraint mapped to different invariants. |
| 6 | B | Clean concession; the ADR is still wrong today. |
| 7 | B | Honest, but the gap is missing from the threat table (F12). |
| 8 | B | Admits the weak clause and names real criteria. |
| 9 | B | Concession with the correct OpenAPI fix. |
| 10 | A | Sound RFC 9110 reasoning, applied consistently. |
| 11 | B | Ranked correctly; "scope" is the only justification. |
| 12 | B | Correct outcome; no plan existed. |
| 13 | B | Correct, but the leader's remaining value is thin (F5). |
| 14 | B | Accurate; no alerting. |
| 15 | B | Accurate, with a quorum queue fix. |
| 16 | C | Real coupling that undercuts R1 (F4). |
| 17 | B | Right key and reasoning; stale ADR and report. |
| 18 | B | Honest limit with the right fixes. |
| 19 | B | Good trade-off analysis; the outbox is the audit log by accident. |
| 20 | A | Correct lock walk-through. |
| 21 | B | Honest; one bad answer from a peer corrupts the search filter. |
| 22 | C | Silent orphan Booking, never agreed with G2; touches A3 (F6). |
| 23 | B | A valid partial rebuttal on `generate_series`; the length gap stands. |
| 24 | C | A false claim in the R2 report section (F1). |
| 25 | B | Accurate, with the right Nginx fix. |
| 26 | B | A valid correction on shutdown order; the readiness flip is inert. |
| 27 | B | Accurate keepalive analysis. |
| 28 | A | Knows their constants and the counter reset. |
| 29 | B | Partial rebuttal accepted; the 4xx semantics remain muddled. |
| 30 | C | O2's own question ("why did it fail?") cannot be answered from logs. |
| 31 | C | Production runs unobserved (F13). |
| 32 | A | Precise about what survives the outbox; honest about crossing groups. |
| 33 | C | I3's codes do not match the report (F2). |
| 34 | C | A security hole conceded; cheap fix not done (F7). |
| 35 | A | An excellent self-correction that goes beyond the question; the underlying gap is serious (F8). |
| 36 | B | Correct reasoning; wording fix only. |
| 37 | B | Concrete answer; plain-text secret and no quotas. |
| 38 | B | Honest about deploy downtime; a sensible rolling fix. |
| 39 | A | Specific 3.13 against 4.x differences, tied to their topology. |
| 40 | C | Staged gate, no real defect caught, flaky checks (F11). |
| 41 | C | Acceptance measures defined but not run; the ADRs rest on them (F3). |
| 42 | B | Honest; points to live evidence as a substitute. |
| 43 | A | A valid rebuttal on coverage scope. |
| 44 | B | A reasonable fallback, but the local `event` step is a mock for G1 purposes. |
| 45 | C | The G1 link is only a liveness check today (F9). |
| 46 | A | Verified facts; the report sentence is slightly ahead. |
| 47 | A | Valid rebuttal with timestamps; my "after the ruleset" was wrong. |
| 48 | C | Highly concentrated authorship; two members untested (F10). |
| 49 | B | Correct ranking and fixes. |
| 50 | B | Complete list of single points of failure; no backups. |

**Distribution:** A: 13, B: 26, C: 11, D: 0.
