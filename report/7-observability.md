# Observability patterns

An operator of Places asks two questions: is it healthy now (how many requests, how many fail, how slow), and why did one request or message go wrong. Metrics answer the first (O1) and log aggregation with a correlation id answers the second (O2). Prometheus, Loki, Tempo and Grafana are services of `docker-compose.yml`, and Grafana loads its data sources and dashboards from `observability/grafana/`, so nothing is set up by hand. The same services and configuration run on the local stack and in production, where they observe the deployed replicas (ADR-0014). In production, one Caddy login gates Grafana and the Prometheus UI on the observability host, and only the Overview dashboard is public (Section \ref{production-topology-three-hosts-and-ip-allowlist}).

The stack runs in production because operators observe the deployed system, not a local copy of it. The presentation feedback of 16 December 2026 rejected ADR-0013's local-only stack on these grounds. To fit it, the instance grew from a `t3.small` (2 GB) to a `c7i-flex.large` (4 GB). We rejected three other ways to run it in production. Keeping the `t3.small` with memory limits and short retention risked an out-of-memory kill of Places during the demo. A second EC2 instance would mean two hosts to deploy and secure, for no gain over one larger instance. Grafana Cloud's free tier would make the production configuration differ from the committed one that O1 is graded on. We also rejected two ways to drop the login. Grafana's anonymous access opens Grafana to anyone without a login [@grafana-anonymous-auth]^["You can make Grafana accessible without any login required by enabling anonymous access in the configuration file."], and its docs do not say which queries an anonymous Viewer may run, so we assume one can read every log and trace. Prometheus has no login, so an ungated Prometheus would make its query API public. Only the Overview skips the login, as a Grafana shared dashboard, which runs only the queries stored on it [@grafana-shared-dashboards]^["Externally shared dashboards can only execute the queries stored on the original dashboard."] (ADR-0014 decision 3).

## O1: application metrics and dashboard

Each replica serves `GET /metrics` on its internal listener (`:3001`), so the Gateway cannot reach it. The metrics are defined in `src/metrics.ts` with `prom-client`.

| Metric | Type | Labels | Answers |
|-------------------------------------|------------|-----------------------|----------------------------|
| `http_requests_total` | counter | `method`, `route`, `status_code`, `listener` | Request rate. |
| `http_request_errors_total` | counter | `method`, `route`, `status_class`, `listener` | Error rate; `status_class` separates `4xx` from `5xx`. |
| `http_request_duration_seconds` | histogram | `method`, `route`, `status_code` | p95 latency; buckets from 5 ms to 5 s. |
| `places_outbox_pending` | gauge | none | Messages saved and not yet sent to the broker (R1). |
| `places_rabbitmq_connected` | gauge | none | `1` if the replica has a broker connection (R1). |
| `places_messages_published_total` | counter | `type` | Messages the outbox relay published and the broker confirmed (I6). |
| `places_messages_consumed_total` | counter | `type`, `result` | Messages consumed, by outcome: `cancelled`, `ignored`, `rejected` (to the dead-letter queue) or `requeued` (I6). |

: The metrics of Places. \label{tab:metrics}

The `requestMetrics` middleware records the three HTTP metrics when a response finishes. It runs before authentication, so a request rejected with `401` is counted too.

This is Richardson's Application metrics pattern [@richardson2019, sec. 11.3.4]^["Services report metrics to a central server that provides aggregation, visualization, and alerting." (p. 373)]. Prometheus scrapes `places-1:3001` and `places-2:3001` every 5 s (`observability/prometheus/prometheus.yml`). The dashboard `observability/grafana/dashboards/`\allowbreak`places-overview.json` is committed and provisioned, with panels for request rate, error rate by `status_class`, p95 latency, outbox depth, broker connection, *R2 · Replicas Up* and recent logs, and a row *I6 · Messaging* with the two message counters, outbox depth and broker connection. The three HTTP panels exclude `/health/*` and `/metrics` so probe and scrape traffic does not mask application traffic. Places is one service, so "per service" means per replica: the three rubric panels split by `replica`.

We use Prometheus and Grafana, the class defaults: they run locally and in production from the same Compose files (ADR-0014), and Prometheus' pull model [@richardson2019, sec. 11.3.4]^["With the pull model, the Metrics Service (or its agent running locally) invokes a service API to retrieve the metrics from the service instance." (p. 375)] shows a stopped replica as a line that ends, with no change to Places. We found no property of Places that favours an alternative.

Limits. Requests rejected before Express matches a route (such as a `401` from authentication middleware or a `404` on an unknown path) carry `route="unmatched"`, while matched routes are normalised by `routeLabel` (`src/metrics.ts`) across both success and error responses. There are no alert rules.

**Demo.** On production, open the dashboard *Places — HA & Observability Overview* on the observability host (`/d/places-overview`). `./scripts/demo.sh traffic` sends requests to the public host `https://places.16-170-80-134.sslip.io`: 30 successful `GET /venues` with a Venue Manager's token, then 10 of each failure. These are no token (`401`), `POST /venues` with a Promoter's token (`403`), and `GET /venues/{venueId}` of no Venue (`404`). *O1 · Request Rate (req/s)* rises, *O1 · Error Rate (4xx / 5xx)* rises by `4xx`, and *O1 · p95 Latency* changes with the load.

## O2: log aggregation with a correlation id

The question: "Request `X` failed or was slow: which replica handled it, and did its message reach the broker?" A Booking is written by one replica and its message may be relayed by the other (R2), a second later and outside any request, so an operator reading one log after another would have to match them by time. The pattern is Log aggregation [@richardson2019, sec. 11.3.2]^["Aggregate the logs of all services in a centralized database that supports searching and alerting." (p. 368); "the log aggregation pipeline sends the logs of all of the service instances to a centralized logging server." (p. 369)], in three parts:

- **A correlation id on every request.** `correlationIdMiddleware` (`src/metrics.ts`) takes `X-Correlation-Id` from the request or generates a UUID, returns it in the response, and stores it in an `AsyncLocalStorage` (`src/logger.ts`), so every log line of the request carries `correlationId` [@richardson2019, sec. 11.3.3]^["When combined with log aggregation, the request ID enables you to easily find all log entries for a particular external request." (p. 371)].
- **The id travels with the data.** A Booking command writes it to the `outbox` row (`correlation_id`, `src/bookings/outbox.ts`), the relay copies it to the AMQP header `x-correlation-id` and to its own log lines, and the `EventCancelled` consumer logs the header of G2's messages. One id therefore links the request, the outbox row and the relayed message.
- **One place to search.** Places writes structured JSON with Pino, with the replica name in each line, to standard output and, when `LOKI_URL` is set, straight to Loki with `pino-loki` (`src/logger.ts`). Successful `2xx` health-probe and `/metrics` scrape logs are emitted at `debug` level (`src/metrics.ts`) so they do not drown out application traffic. Grafana searches both replicas at once. `replica` is a Loki label and the correlation id is not, since one value per request would make the index grow with the traffic. The search is a text filter: `{application="places"} |= "<id>"`.
- **One page per request.** A second committed dashboard, *Places — Request Trace* (`observability/grafana/dashboards/`\allowbreak`places-request-trace.json`), takes the correlation id from its URL, `/d/places-request-trace?var-correlation_id=<id>`, so a link answers the question with no Explore and no editor role. *O2 · Logs* shows the id's log lines from both replicas. Next to it, *O2 · Matching traces* lists the Tempo traces whose spans carry the attribute `correlation_id`, which `correlationIdMiddleware` sets on the current span. A link that also carries the trace id, `/d/places-request-trace?var-correlation_id=<id>&var-trace_id=<trace>`, opens the logs and the spans at once; the demo prints that link. A link with only the correlation id needs one click on the trace id in *O2 · Matching traces* to show the spans in *O2 · Trace*, whose title says so until then. The click is needed because Grafana's traces panel draws only a trace looked up by its id, not the result of a TraceQL search, and a dashboard variable cannot take the id from a Tempo search.

Alternatives. The health endpoints say whether a replica is up, not why a request failed. Distributed tracing answers a similar question and Places ships it too (`src/tracing.ts`, exporting to Tempo, with `trace_id` in each log line linking Loki to Tempo). We demonstrate the correlation id because it also follows a Booking through the outbox to the broker. A log shipper such as Promtail or Alloy was rejected in ADR-0012: it needs the host's Docker socket mounted in a container, and pushing from the process needs no privileged mount, at the price of a dependency in the application. If Loki is unreachable, Places still logs to standard output.

Limits. Places accepts any `X-Correlation-Id` without a length or character check and stores it in the outbox and the logs; the JSON encoding of the logs stops it forging a log line. If the Gateway does not forward the header, the id starts inside Places. Loki keeps logs until its volume is removed.

**Demo.** On production, `./scripts/demo.sh o2` sends `GET /venues` to the public host with `X-Correlation-Id: demo-<time>`. Places answers the id back, and its trace in a `traceresponse` header (W3C Trace Context Level 2: `00-<trace id>-<span id>-<flags>`), set by `correlationIdMiddleware`. The script prints the Request trace link with both ids, `/d/places-request-trace?var-correlation_id=<id>&var-trace_id=<trace id>`, on the observability host. The link carries no credentials: the browser asks for the observability login. The page shows the request's log line and its spans.

A Booking shows the id crossing the outbox:

1. On the local stack, send a Booking with a chosen id:

   ```sh
   curl -H 'X-Service-Name: events' -H 'Content-Type: application/json' \
     -H 'X-Correlation-Id: demo-1' \
     -d '{"eventId":"...","promoterId":"...","venueId":"...",
          "firstDay":"2027-03-01","lastDay":"2027-03-02"}' \
     localhost:8081/bookings
   ```

2. In Grafana, open `/d/places-request-trace?var-correlation_id=demo-1`. Three lines appear: the request finishing and `Wrote outbox message` on one replica, and `Published outbox message` on the replica that holds the relay's lock. Two processes, one id. The link the demo prints also carries the request's trace id, so the Request trace dashboard shows its spans at once; with only the correlation id, click the trace id in *O2 · Matching traces*.
3. On production, during `scripts/demo.sh r1`, the script posts its own Booking with `X-Correlation-Id: demo-outage-<time>` and prints that id. Open Request trace on the observability host at `/d/places-request-trace?var-correlation_id=demo-outage-<time>`: it shows the request and `Wrote outbox message` but no `Published outbox message` until the `iptables` rule is removed. This answers "did its message reach the broker?".
