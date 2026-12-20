<!-- Continues "Service APIs and collaborations" from 4a-service-apis-rest.md; split so both halves can be written in parallel. -->

## Messaging and collaborations

Besides its REST API, Places talks to the other groups through messages on the broker that G4 runs. Richardson describes such an asynchronous API by its message channels, its message types and their formats [@richardson2019, sec. 3.3.3]^["The specification for a service’s asynchronous API must, as figure 3.9 shows, specify the names of the message channels, the message types that are exchanged over each channel, and their formats." (p. 89)]. This section does that for the three messages Places publishes or consumes, justifies what they carry and why Places reads Ratings from Reviews over REST instead, explains how their delivery stays reliable, and ends with a diagram of every flow, REST and broker, between Places and the other groups.

### Messages

All three are what Richardson calls *event* messages: each indicates that something notable has occurred in the sender, and an event is often a domain event, a state change of a domain object [@richardson2019, sec. 3.3.1]^["Event—A message indicating that something notable has occurred in the sender." (p. 86); "An event is often a domain event, which represents a state change of a domain object such as an Order, or a Customer." (p. 86)]. Each goes on a publish-subscribe channel, which delivers each message to all of the attached consumers, so every group that subscribes gets its own copy [@richardson2019, sec. 3.3.1]^["A publish-subscribe channel delivers each message to all of the attached consumers." (p. 87)]. Places publishes on a channel of its own, the *Places topic*: a durable topic exchange named `places`, on which each message's routing key is its type, `BookingConfirmed` or `BookingCancelled`, so that a consumer binds only to the types it handles. It reads *Event cancelled* from G2's durable topic exchange `events`, on which Promoters and Events (G2) publishes its Event messages with each message's type as its routing key (L4). The broker is RabbitMQ: in production, Group 4's Amazon MQ RabbitMQ 3.13, which Places joins as user `g5-places`, and locally `rabbitmq:4-management-alpine` in Places' own Compose (ADR-0009, ADR-0013). We chose RabbitMQ over the class default, Apache Kafka, because all five groups share one broker, Places exchanges low-volume domain events that need topic-exchange routing and per-queue dead-letter exchanges rather than partitioned log replay, and publisher confirms with durable queues and manual acknowledgements give at-least-once delivery with a smaller local footprint. Which broker fits best depends on the application's requirements [@richardson2019, sec. 3.3.4]^["Which kind of message broker is the best fit depends on your application’s requirements." (p. 92)]. Kafka is designed for very large scale and can keep messages for a configurable period, so consumers can process them again [@newman2021, ch. 5]^["Firstly, it is designed for very large scale" (PDF p. 180); "With Kafka, messages can be stored for a configurable period." (PDF p. 180); "This can allow consumers to reingest messages that they had already processed" (PDF p. 180)]. Places needs neither.

Messages are JSON, a text-based message format [@richardson2019, sec. 3.1.4]^["The first category is text-based formats such as JSON and XML." (p. 71)]. A message format has to be one every language can use [@richardson2019, sec. 3.1.4]^["it’s essential to use a cross-language message format." (p. 71)], and every group's stack can read and write JSON. They follow the conventions of NFR-9 that the REST API section proposes (Table \ref{tab:conventions}): UUIDs for ids, ISO 8601 for dates and times, whole days in the Europe/Lisbon time zone, and amounts in EUR as decimal strings with two decimals. All messages across G2, G3 and G5 share one envelope: `{ messageId, type, occurredAt, schemaVersion: 1, payload }`, with AMQP properties `persistent: true`, `contentType: "application/json"`, `messageId` (a UUID v4 generated once in the outbox row so retries reuse it), and `type` (ADR-0009). Tables \ref{tab:booking-confirmed} to \ref{tab:event-cancelled} list the envelope `type` and `payload` fields. Every message Places sends carries the Booking id (NFR-6).

Places reads only the fields it needs from a message and ignores any others. For evolving an API, Richardson recommends the Robustness principle: be conservative in what you do, be liberal in what you accept from others [@richardson2019, sec. 3.1.3]^["Be conservative in what you do, be liberal in what you accept from others." (p. 70)]. Places also ignores messages of types it doesn't handle, such as *Event scheduled* on `events` (FR-27). We ask the consumers of Places' messages to read them the same way, so that Places can add a field without breaking them.

#### *Booking confirmed* {.unnumbered .unlisted}

Channel
:   The Places topic.

Producer
:   Places, from `requestBooking`.

Consumers
:   Billing (G3), via its durable queue `g3.billing.BookingConfirmed`, which creates the bill for the Booking, and for a Rebooking carries a paid bill over from the Booking it replaces.

Sent when
:   Places has created a Booking (FR-24). Places saves the message with the Booking and publishes it shortly after, as Reliable delivery below explains.

| Field | Type | Meaning |
|--------------------|------------|--------------------------------------------------------------------|
| `type` | string | `BookingConfirmed`. |
| `bookingId` | UUID | The Booking. Consumers drop a second message with the same Booking id. |
| `eventId` | UUID | The Event the Venue is booked for. |
| `promoterId` | UUID | The Event's Promoter, whom Billing bills, by user id: the Promoter's immutable UUID from Users (G4)'s JWT `sub` claim (Table \ref{tab:identity}). |
| `venueId` | UUID | The Venue booked. |
| `venueManagerId` | UUID | The Venue's Venue Manager. Billing stores it on each bill, for paying the Venue Manager in a later delivery. |
| `firstDay` | date | The first day of the Booking. |
| `lastDay` | date | The last day of the Booking, included. |
| `amount` | string | The number of days × the Venue's price per day when the Booking was created (FR-22): an amount in EUR as a decimal string with two decimals, such as `"800.00"`. |
| `replacesBookingId` | UUID | For a Rebooking, the Booking it replaces; left out otherwise. Billing reads it to carry a paid bill over to the new Booking, so that a Promoter who postpones doesn't pay twice. |

: The fields of *Booking confirmed*. \label{tab:booking-confirmed}

#### *Booking cancelled* {.unnumbered .unlisted}

Channel
:   The Places topic.

Producer
:   Places, from `cancelBooking`, `cancelVenueBooking` or `handleEventCancelled`. For a Rebooking, `requestBooking` publishes it for the Booking being replaced.

Consumers
:   Events (G2), via its durable queue `g2.event-service.booking-cancelled`, which matches the message to its Event by `bookingId` and ignores it when `cancelledBy` is `events`; when the Venue Manager cancelled, this message is the only way Events learns that its Event no longer has the Venue (L15). Billing (G3), via its durable queue `g3.billing.BookingCancelled`, which cancels the Booking's bill if the Promoter hasn't paid it yet. Sec. \ref{messages-through-the-shared-broker-i6} follows this message through the production demo, from the Venue Manager's cancellation to both consumers' reactions.

Sent when
:   Places has cancelled a Booking, whoever cancelled it (FR-32).

| Field | Type | Meaning |
|------------------|-----------|---------------------------------------------------------------|
| `type` | string | `BookingCancelled`. |
| `bookingId` | UUID | The Booking cancelled. |
| `eventId` | UUID | The Event that held it. |
| `promoterId` | UUID | The Event's Promoter, by user id. |
| `venueId` | UUID | The Venue that was booked. |
| `cancelledBy` | string | `events` when Events cancelled it, with a Booking cancellation, a Rebooking or through *Event cancelled*; `venue-manager` when the Venue's Venue Manager did. `events` is Events' `X-Service-Name` (Table \ref{tab:identity}). |
| `reason` | string | The reason given, left out when none was. |

: The fields of *Booking cancelled*. \label{tab:booking-cancelled}

#### *Event cancelled* {.unnumbered .unlisted}

Channel
:   G2's exchange `events`.

Producer
:   Promoters and Events (G2).

Consumers
:   Places, via its durable queue `g5.event-cancelled` (the RabbitMQ competing-consumer equivalent of Kafka's `group_id`), which runs `handleEventCancelled` (FR-26), and any other group that subscribes. Places checks `events` passively because G2 owns it, and routes malformed JSON or invalid envelopes to its dead-letter queue `g5.event-cancelled.dlq` via dead-letter exchange `g5.dlx` (ADR-0009).

Sent when
:   An Event is cancelled. G2 also publishes *Event scheduled* and other messages on `events`, which Places ignores (FR-27).

G2 designs this message, so the table lists only the fields Places relies on (`payload.eventId`; G2 confirmed that extra fields such as `reason` and `reservationId` may be ignored). Its routing key on `events` is its type, `EventCancelled` (L4).

| Field | Type | Meaning |
|------------------|-----------|---------------------------------------------------------------|
| `type` | string | `EventCancelled`. |
| `eventId` | UUID | The cancelled Event: the same id Events sent in its Booking request. |

: The fields of *Event cancelled* that Places reads. \label{tab:event-cancelled}

### Why these messages and calls

#### Places keeps a copy of each Venue's Rating {.unnumbered .unlisted}

Reviews computes each Venue's Rating, and Places needs it for the minimum Rating filter of search (FR-11, FR-14) and to return with the Venue (FR-10). We considered three options.

- **Ask Reviews for the Ratings on each search.** Rejected. A search with a minimum Rating would find the Venues that match its other filters, ask Reviews for the Rating of each, and drop those below the minimum in memory, so the filter couldn't be part of the SQL query that does the rest of the search. Every such search would wait on a call to Reviews, which puts the 2-second target of NFR-1 at risk, and would fail while Reviews is down, against NFR-7. Richardson's point is general: each synchronous call to another service while handling a request lowers the availability of the operation [@richardson2019, sec. 3.4.1]^["synchronous communication with other services as part of request handling reduces application availability." (p. 103); "the availability of a system operation is the product of the availability of the services that are invoked by that operation." (p. 104); "Each additional service that participates in handling a request further reduces availability." (p. 104)].
- **Keep a copy, updated from a *Rating changed* message.** Rejected, though it was our first choice. Richardson's remedy is for a service to replicate the data it needs from another service, kept up to date by the events that service publishes [@richardson2019, sec. 3.4.2]^["A service maintains a replica of the data that it needs when processing requests." (p. 105); "Consumer Service and Restaurant Service publish events whenever their data changes." (p. 105); "Order Service subscribes to those events and updates its replica." (p. 105)]. That needs Reviews to publish the message. G1 first declined, then said it might, pending a decision within its group, once it had agreed to return every Venue's Rating in one call. We told G1 that call is enough (L6). A refresh is one call every five minutes, and it corrects itself: each refresh reads every Rating again, so an answer that failed or was saved out of order is put right by the next one. A lost message, by contrast, would leave a Venue's Rating wrong until its next review, unless Reviews sent its messages as reliably as Places does through its outbox (Reliable delivery below), which we can't require of G1. All the message would add is freshness.
- **Keep a copy, refreshed from Reviews' REST API (chosen).** Places keeps the copy and keeps it up to date by asking Reviews for every Venue's Rating, in one call every five minutes. Places then answers every search and `getVenue` from its own database, whether Reviews is up or not, and the minimum Rating filter stays in the SQL query. The cost is that a Venue's Rating can lag behind its latest review by up to five minutes, which matters little for a search filter, and that a Venue has no Rating until a refresh reads one for it, and loses it when Reviews no longer lists the Venue (FR-33).

#### Refreshing the Ratings {.unnumbered .unlisted}

Every five minutes, Places runs `refreshRatings`, which makes one call, Reviews' `GET /api/v1/ratings/venues` (no user token is needed; Places sends `X-Service-Name: places`, which G1 treats as informational). The answer lists the `venueId`, `average`, `count` and `stampedAt` of every Venue with at least one review, and Places saves each entry's `average` and `stampedAt` as that Venue's Rating, whether the Venue is Listed or Unlisted (FR-33). A Venue missing from the answer has no reviews, including one whose last review was removed by its author or by an administrator of Reviews. It loses the Rating it holds, and a search with a minimum Rating leaves it out (FR-14). When Reviews doesn't answer, every Venue keeps the Rating it holds until the next refresh, and search goes on using it (NFR-7).

Two refreshes can overlap, when several copies of Places run or a refresh takes longer than five minutes, and the answer Reviews gave first could then be saved last, replacing a newer Rating with an older one, or clearing it. So Places replaces the Rating it holds only with one stamped no earlier (FR-34). A Venue missing from the answer has no `stampedAt`, so Places compares its Rating with the answer's `Date` header instead: the date and time at which the answer was originated, which an origin server with a clock must send on every 2xx, 3xx and 4xx answer [@rfc9110, sec. 6.6.1]^["The Date header field represents the date and time at which the message was originated"; "An origin server with a clock (as defined in Section 5.6.7) MUST generate a Date header field in all 2xx (Successful), 3xx (Redirection), and 4xx"], and which G1 confirmed it preserves without stripping (L13). Places clears only a Rating stamped no later. Every stamp comes from Reviews' clock, so the rule doesn't depend on Places' clock agreeing with Reviews'. Places applies the rule with two statements, the first run for each entry in the answer, which also change nothing for a Venue removed in the meantime:

```sql
-- each Venue in the answer
UPDATE venue
SET    rating_average = :average, rating_stamped_at = :stamped_at
WHERE  id = :venue_id
AND    (rating_stamped_at IS NULL OR rating_stamped_at <= :stamped_at);

-- every Venue missing from the answer
UPDATE venue
SET    rating_average = NULL, rating_stamped_at = NULL
WHERE  id <> ALL (:answer_venue_ids)
AND    rating_stamped_at <= :answer_date;
```

When two copies of Places run these for one Venue at once, the second waits for the first to commit, then checks its `WHERE` clause against the Rating the first wrote [@postgresql-isolation, sec. 13.2.1]^["the would-be updater will wait for the first updating transaction to commit or roll back (if it is still in progress)."; "The search condition of the command (the WHERE clause) is re-evaluated to see if the updated version of the row still matches the search condition."], so an older answer saved last can't replace a newer Rating or clear it. Two cases slip through, and the next refresh puts both right. `Date` gives the time of day as an hour, a minute and a second [@rfc9110, sec. 5.6.7]^["time-of-day = hour “:” minute “:” second ; 00:00:00 - 23:59:60 (leap second) hour = 2DIGIT minute = 2DIGIT second = 2DIGIT"], so a clearing within a second of a Rating's stamp can be refused or let through wrongly. And a Venue cleared by a newer answer has no Rating, so an older answer saved after it gives the Venue its old Rating back.

#### Billing creates the bill from *Booking confirmed* {.unnumbered .unlisted}

The professor expects Places to emit a billing for each Booking: something that lets Billing (G3) bill the Promoter. We considered three ways.

- **Places calls Billing's REST API to create the bill.** Rejected. `requestBooking` would then succeed only while Billing is up, the loss of availability Richardson warns of [@richardson2019, sec. 3.4.1]^["Because these services use HTTP, they must all be simultaneously available in order for the FTGO application to process the CreateOrder request." (p. 104); "The FTGO application couldn’t create orders if any one of these three services is down." (p. 104)]. A call that failed after the Booking was saved would leave a Booking with no bill, the failure the transactional outbox below exists to prevent.
- **Places publishes *Bill issued*.** Rejected. A bill is Billing's concept, so Places would be modelling another group's domain, and the message would serve only Billing.
- **Places publishes *Booking confirmed*, and Billing creates the bill (chosen).** The message states a fact in Places' own domain, so it serves any group that needs that fact, not only Billing. It carries everything a bill needs, the Promoter, the days and the amount, so Billing never has to call Places back; Richardson calls this *event enrichment* [@richardson2019, sec. 5.3]^["An alternative approach known as event enrichment is for events to contain information that consumers need." (p. 162); "It simplifies event consumers because they no longer need to request that data from the service" (p. 162)]. Places computes the amount because only Places knows the Venue's price per day, and fixes it when the Booking is created (FR-22).

When *Booking cancelled* arrives, Billing cancels the Booking's bill if the Promoter hasn't paid it yet, and refunds no paid bill, whoever cancelled the Booking. G3 has told us this is deliberate for delivery 1. The Open points section says what it means when a Venue Manager cancels.

A Rebooking publishes *Booking cancelled* (`cancelledBy: events`) for the old Booking, then *Booking confirmed* for the new one, both written to the outbox in the transaction that replaces the Booking. Without a link between them, Billing would cancel the old bill only if it were unpaid and bill the new Booking in full, so a Promoter who paid and then postponed would pay twice. *Booking confirmed* therefore carries `replacesBookingId`, and G3 has told us that Billing reads it and carries the old Booking's paid bill over to the new Booking.

### Reliable delivery

We assume the broker delivers each message at least once. Most message brokers promise to deliver a message at least once, and the broker delivers an unacknowledged message again; a broker may also fail to preserve order when it redelivers [@richardson2019, sec. 3.3.6]^["most message brokers promise to deliver a message at least once." (p. 95); "The message broker will deliver the unacknowledged message again" (p. 95); "you may be using a message broker that doesn’t preserve ordering when redelivering messages." (p. 95)]. The broker is RabbitMQ: in production, Group 4's Amazon MQ RabbitMQ 3.13, which Places joins as user `g5-places`, and locally `rabbitmq:4-management-alpine` in Places' own Compose (ADR-0009, ADR-0013). We propose to every group how to get at-least-once delivery from it. A publisher sends persistent messages and waits for the broker to confirm each one. For a persistent message routed to a durable queue, that confirm is sent only after the message is on disk [@rabbitmq-confirms]^["For persistent messages routed to durable queues, this means persisting to disk."; "basic.ack for a persistent message routed to a durable queue will be sent after persisting the message to disk."]. A consumer reads from a durable queue of its own and acknowledges a message only after handling it. With manual acknowledgements, RabbitMQ requeues any delivery that was not acknowledged when the consumer's channel or connection closes [@rabbitmq-confirms]^["When manual acknowledgements are used, any delivery (message) that was not acked is automatically requeued when the channel (or connection) on which the delivery happened is closed."]. RabbitMQ also confirms a message once the exchange verifies it won't route to any queue [@rabbitmq-confirms]^["For unroutable messages, the broker will issue a confirm once the exchange verifies a message won't route to any queue (returns an empty list of queues)."]. Each consumer therefore binds its queue before the first message it needs is sent. Nothing below depends on more than at-least-once delivery. Reliability then has two sides: Places must get each of its messages to the broker (NFR-4), and every consumer, Places included, must cope with receiving a message twice (NFR-5, NFR-6).

#### Publishing through a transactional outbox {.unnumbered .unlisted}

When a command creates or cancels a Booking, its message must reach the broker exactly when the change is saved. We considered three ways.

- **Publish to the broker after the commit.** Rejected. If Places stops between committing a Booking and publishing *Booking confirmed*, the message is lost and Billing never bills the Booking. Publishing before the commit fails the other way: if the commit then fails, Billing bills a Booking that doesn't exist.
- **One distributed transaction across the database and the broker.** Rejected. The two writes would then be one distributed transaction spanning the database and the broker. Richardson says distributed transactions aren't a good choice for modern applications, and many modern brokers, such as Apache Kafka, don't support them [@richardson2019, sec. 3.3.7]^["Both the database update and the sending of the message must happen within a transaction." (p. 97); "The traditional solution is to use a distributed transaction that spans the database and the message broker." (p. 97); "distributed transactions aren’t a good choice for modern applications." (p. 97); "many modern brokers such as Apache Kafka don’t support distributed transactions." (p. 97)].
- **A transactional outbox with a polling relay (chosen).** The command writes the message as a row of an *outbox* table in the same database transaction that saves the change, so the row exists exactly when the change does. A relay then reads the rows and publishes them. These are Richardson's Transactional outbox and Polling publisher patterns [@richardson2019, sec. 3.3.7]^["Publish an event or message as part of a database transaction by saving it in an OUTBOX in the database." (p. 98); "Publish messages by polling the outbox in the database." (p. 98)], and they need nothing beyond Places' own PostgreSQL database. His other relay, Transaction log tailing, reads the database's transaction log instead of polling the outbox [@richardson2019, sec. 3.3.7]^["A sophisticated solution is for MessageRelay to tail the database transaction log" (p. 99)]. Polling the database works reasonably well at low scale [@richardson2019, sec. 3.3.7]^["Polling the database is a simple approach that works reasonably well at low scale." (p. 98)]. At Places' load we accept that cost. Tailing can instead use a tool such as Debezium, which publishes database changes to the Apache Kafka message broker [@richardson2019, sec. 3.3.7]^["Debezium (http://debezium.io)—An open source project that publishes database changes to the Apache Kafka message broker." (p. 100)].

The relay runs inside Places. Every second it reads the outbox rows not yet sent, in the order they were inserted, publishes each to the Places topic, and marks a row as sent once the broker has accepted it. If the broker refuses a row, the relay stops there and tries again a second later. Three details matter.

1. If Places stops after the broker accepts a message but before the row is marked, the relay publishes the message again when Places restarts. This is how Places itself can send a message twice, and why consumers deduplicate.
2. The relay marks each row rather than remembering the last row it sent. Rows are numbered as they are inserted, but transactions can commit in a different order, so a row can appear after a row with a higher number has been sent. A relay that only looked past the highest number it had sent would skip it.
3. If several copies of Places run, only one of them runs the relay at a time. A Booking's *Booking confirmed* then always leaves before its *Booking cancelled*.

The relay adds up to a second between a change and its message. Billing doesn't need the message sooner, and Events doesn't wait for it: it learns the result of its own Booking requests and cancellations from Places' REST answers.

#### Consumers deduplicate by Booking id {.unnumbered .unlisted}

Richardson gives a consumer two ways to cope with a duplicate: make its handler idempotent, so that handling a message twice has the effect of handling it once, or record the ids of the messages it has handled and discard those it sees again [@richardson2019, sec. 3.3.6]^["There are a couple of different ways to handle duplicate messages" (p. 95); "Write idempotent message handlers." (p. 95); "Track messages and discard duplicates." (p. 95); "Application logic is idempotent if calling it multiple times with the same input values has no additional effect." (p. 96); "A simple solution is for a message consumer to track the messages that it has processed using the message id and discard any duplicates." (p. 96)]. A Booking is confirmed once and cancelled at most once, so a message's type and Booking id identify it, and consumers need no separate message id. We ask each consumer to key what it keeps on the Booking id, and G3 has adopted this for Billing.

- **Billing** keeps one bill per Booking id, so a second *Booking confirmed* for a Booking creates nothing, and cancelling a cancelled bill changes nothing. If *Booking cancelled* arrives for a Booking with no bill, Billing records the Booking as cancelled, and a later *Booking confirmed* for it creates no bill, so Billing never bills a Booking that no longer exists.
- **Events** reads *Booking cancelled* as news about the Booking it names, not about the Event. Keyed on the Event, a duplicate would do harm: a Rebooking replaces an Event's Booking with a new one (US-4), and a late copy of the first Booking's *Booking cancelled* would then seem to cancel the new one. Keyed on the Booking id, the copy matches no Booking Events holds, and changes nothing.

#### Places' handlers are safe to run twice {.unnumbered .unlisted}

Places takes the first of Richardson's two ways: its only handler, `handleEventCancelled`, is idempotent (NFR-5), so Places keeps no table of the messages it has handled and doesn't depend on G2 giving its messages unique ids. Places acknowledges a message only after the transaction that handles it has committed, so if Places stops while handling one, the broker delivers it again rather than losing it.

- **`handleEventCancelled`** removes the Event's Booking, if it has one that hasn't ended, and queues *Booking cancelled*, in one transaction. A second delivery finds no Booking and does nothing. The removal is a single `DELETE`, so if two copies of Places handle the same message at once, or Events cancels the same Booking over REST at that moment, the second `DELETE` waits for the first to commit [@postgresql-isolation, sec. 13.2.1]^["the would-be updater will wait for the first updating transaction to commit or roll back (if it is still in progress)."; "UPDATE, DELETE, SELECT FOR UPDATE, and SELECT FOR SHARE commands behave the same as SELECT in terms of searching for target rows: they will only find target rows that were committed as of the command start time."]. Only one *Booking cancelled* is queued per Booking, whichever way it was cancelled.

### Collaborations

Figure \ref{fig:architecture} draws Places as it is deployed, and every REST call and message between it and the other groups. A collaboration is a synchronous REST call when the caller needs the answer before it can go on. It goes through the broker when the sender only states a fact, which any number of groups may act on in their own time. Messages also keep each group's availability its own: Places books Venues while Billing is down, and its messages wait on the broker [@richardson2019, sec. 3.4]^["the message broker buffers messages until they can be consumed." (p. 105); "even if Consumer Service is down, for example, Order Service still creates orders" (p. 108); "Eventually, Consumer Service will come back up and process any queued messages" (p. 108)].

```{=latex}
\begin{figure}[htbp]
\centering
\resizebox{\linewidth}{!}{\begin{tikzpicture}[
    box/.style={draw, rounded corners, align=center, minimum width=1.9cm, minimum height=0.8cm, font=\small},
    system/.style={box, very thick, font=\small\bfseries},
    channel/.style={draw, align=center, minimum width=1.9cm, minimum height=0.7cm, font=\small},
    group/.style={draw, dotted, inner sep=5pt},
    rest/.style={-{Stealth[length=2.2mm]}},
    msg/.style={-{Stealth[length=2.2mm]}, dashed},
    lbl/.style={font=\scriptsize\ttfamily, align=center, fill=white, inner sep=1pt}]
  \node[box] (person) at (-5.8,9) {Promoter or\\Venue Manager};
  \node[box] (gateway) at (-5.8,6) {Gateway\\(G4)};
  \node[box] (users) at (-5.8,3.6) {Users\\(G4)};
  \node[box] (tickets) at (-1.8,9) {Tickets\\(G3)};
  \node[box] (events) at (6.0,9) {Events\\(G2)};
  \node[box] (nginx) at (0,6) {Nginx};
  \node[system] (p1) at (-1.1,3.6) {places-1};
  \node[system] (p2) at (1.1,3.6) {places-2};
  \node[box] (pg) at (0,1.2) {PostgreSQL};
  \node[group, fit=(p1) (p2)] (places) {};
  \node[group, inner sep=9pt, fit=(nginx) (places) (pg), label={[font=\scriptsize]below:Places (G5)}] {};
  \node[channel] (exevents) at (5.4,6.0) {exchange\\\texttt{events}};
  \node[channel] (explaces) at (5.4,3.0) {exchange\\\texttt{places}};
  \node[group, inner sep=8pt, fit=(exevents) (explaces), label={[font=\scriptsize]below:Broker (G4)}] {};
  \node[box] (billing) at (6.6,-0.4) {Billing\\(G3)};
  \node[box] (reviews) at (3.7,0.6) {Reviews\\(G1)};

  % Synchronous REST calls
  \draw[rest] (person) -- node[lbl] {POST /users/login\\/venues, /venues/\{venueId\}/\ldots} (gateway);
  \draw[rest] (gateway) -- node[lbl] {POST /users/login} (users);
  \draw[rest] (gateway) -- node[lbl, above=1pt] {/venues,\\/venues/\{venueId\}/\ldots} (nginx);
  \draw[rest] (tickets.south) -- node[lbl] {GET /venues/\{venueId\}} (nginx.north west);
  \draw[rest] (events.west) -| (nginx.north);
  \node[lbl, anchor=north] at (2.7,8.85) {GET /venues\\GET /venues/\{venueId\}\\POST /bookings\\GET /bookings?eventId=\{eventId\}\\DELETE /bookings/\{bookingId\}};
  \draw[rest] (nginx) -- (p1);
  \draw[rest] (nginx) -- (p2);
  \node[lbl] at (0,4.75) {every\\route};
  \draw[rest] (places) -- node[lbl] {SQL} (pg);
  \draw[rest] (places.west) -- node[lbl, above=1pt] {GET /.well-known/\\jwks.json} (users);
  \draw[rest] (places.south east) -- node[lbl, pos=0.7] {GET /api/v1/\\ratings/venues} (reviews.north west);

  % Asynchronous messages
  \draw[msg] (events) -- node[lbl] {EventCancelled} (exevents);
  \draw[msg] (exevents.west) -- node[lbl] {EventCancelled} (places.north east);
  \draw[msg] (places.east) -- node[lbl, above=1pt] {BookingConfirmed,\\BookingCancelled} (explaces);
  \draw[msg] (explaces.south east) -- node[lbl, pos=0.6] {BookingConfirmed,\\BookingCancelled} (billing);
  \draw[msg] (explaces.east) -- ++(1.3,0) |- node[lbl, pos=0.25] {BookingCancelled} (events.east);
\end{tikzpicture}}
\caption{Places as deployed, and its collaborations with the other groups. Solid arrows are synchronous calls, from the caller to the service it calls, labelled with their REST endpoints; the Gateway forwards every \texttt{/venues} route of \texttt{openapi.yaml}. Nginx spreads each request over Places' two replicas, which share one PostgreSQL database. Dashed arrows are messages, from the producer to an exchange on G4's broker and from the exchange to each consumer, labelled with their routing keys, which are the messages' types.}
\label{fig:architecture}
\end{figure}
```

Each collaboration is a REST call or a message for its own reason.

- **Promoters and Venue Managers call Places through the Gateway**, with a token from G4's Users service, since a user waits for the answer. Places also checks each token's signature against the keys Users publishes.
- **Events calls Places** to search and read Venues, request a Booking, read its Event's Booking and cancel a Booking, because Events needs each answer before it goes on, for the reasons the REST API section gives.
- **Tickets reads a Venue by its id** for its name and address, once per Event, when Events publishes the Event. Places publishes no messages about Venues that Tickets could keep a copy from.
- **Places reads every Venue's Rating from Reviews**, in one call every five minutes. Each refresh reads every Rating again, so a refresh that fails is put right by the next, and search never calls Reviews.
- **Events publishes *Event cancelled* on `events`**: it states the fact once for every group that cares, and needs no answer.
- **Places publishes *Booking confirmed* and *Booking cancelled* on `places`**. A Booking doesn't wait for Billing, one *Booking cancelled* serves both Events and Billing, and it tells Events of a Venue Manager's cancellation without Events asking. Events matches it by `bookingId`.

Events and Tickets call Places' internal listener directly rather than through the Gateway (behind Caddy's IP allowlist in production, ADR-0011), and name themselves with the `X-Service-Name` header (Table \ref{tab:identity}). Places calls Reviews directly with `X-Service-Name: places` and no user token; G1 treats that header as informational and does not authenticate on it, since its Rating calls only read (L13).
G3 has confirmed that Tickets reads a Venue with a REST GET.
