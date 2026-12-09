# Use RabbitMQ as the shared message broker instead of Kafka

Places publishes `BookingConfirmed` and `BookingCancelled` and consumes `EventCancelled` through the shared **RabbitMQ** broker run by Group 4 (Amazon MQ RabbitMQ 3.13 in production, `rabbitmq` container locally), using durable `topic` exchanges (`places` and `events`) with each message's type as its routing key and per-consumer durable queues. This replaces the class default (**Apache Kafka**, Lecture 8) to align with all other groups on one shared broker as required for cross-group integration.

## Considered options

- **Apache Kafka (class default).** Rejected. Kafka's strengths are high-throughput partitioned append-only logs, long-term event retention, and stream replay across consumer offsets. Places exchanges low-volume domain events (tens to hundreds of Bookings and Event cancellations, not high-frequency telemetry) and needs neither log replay nor partitioned stream ordering — consumers deduplicate by `bookingId` (`docs/adr/0004-billing-from-booking-confirmed.md`) and `handleEventCancelled` is idempotent. Running Kafka also carries higher operational footprint (broker + KRaft/ZooKeeper configuration, topic pre-provisioning, heavier local container memory) and would break shared-broker integration because Groups 2, 3, and 4 have already implemented RabbitMQ (including Group 4's deployed Amazon MQ instance).
- **RabbitMQ (chosen).** Fits Places' routing and delivery profile cleanly while keeping one shared broker across all five groups:
  - **Routing:** Durable `topic` exchanges route by message type (`BookingConfirmed`, `BookingCancelled`, `EventCancelled`), so each consumer binds a durable queue only to the event types it handles without downloading and discarding unrelated events from a shared topic.
  - **Delivery guarantees and persistence:** Publisher confirms with persistent messages routed to durable queues plus manual consumer acknowledgements provide at-least-once delivery surviving broker restarts, matching our transactional outbox (`docs/adr/0006-transactional-outbox.md`) and idempotent consumers. Per-queue Dead Letter Exchanges (DLX) isolate malformed messages cleanly without stalling a partition.
  - **Ordering:** RabbitMQ does not guarantee strict ordering across redeliveries, which is acceptable because Places publishes `BookingConfirmed` and `BookingCancelled` sequentially through a single-leader outbox relay and consumers handle out-of-order cancellation before confirmation (`docs/adr/0004-billing-from-booking-confirmed.md`).
  - **Scaling and cost:** Competing consumers on a durable queue scale horizontally alongside multiple Places replicas with minimal RAM locally (`rabbitmq:4-management-alpine` in Docker Compose) and a managed single-instance Amazon MQ broker on Group 4's cloud account.

## Consequences

- Every asynchronous interaction in the Delivery 2 report must document its RabbitMQ exchange, routing key (message key), durable queue name (the RabbitMQ equivalent of Kafka's `group_id` consumer group), and DLX/ack policy to satisfy rubric items A4 and I6.
- Places declares its `places` durable topic exchange and its consumer queue on the `events` exchange idempotently on startup (`assertExchange` / `assertQueue` / `bindQueue`) so the subsystem boots cleanly from a fresh `docker compose up` with no manual broker setup (rubric item I5).
- Envelope format (`messageId`, `type`, `occurredAt`, `schemaVersion`, `payload`) must be aligned with Groups 2 and 3 in Session 1 before implementing the publisher and consumer.
