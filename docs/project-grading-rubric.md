# COSN Group Project: Grading Rubric

> Source: `docs/assets/project-grading-rubric.pdf` (FEUP, DevOps and Cloud Computing).

The project is graded out of **20 points** on five criteria:

- **Resilience:** 2
- **Observability:** 2
- **Architecture:** 5
- **Implementation:** 8
- **Integration:** 3

Each criterion is split into items with a fixed value and a step you show in the demo, so every group knows in advance what earns each point.

## How grading works

Every item below is **pass/fail**: it earns its full points if all of its conditions are met, and zero otherwise.

We do not grade how elegant or how big your solution is, and we do not compare groups. The items are written so that you can check them yourselves before the demo; if an item is unclear, ask us before the deadline.

Each item needs **three kinds of evidence**, unless it says otherwise:

1. **Report:** a section that describes what you did and justifies the decision ("All architectural decisions should be justified").
2. **Pointer:** a link or path to the implementation in your GitHub repository (file, folder or workflow run).
3. **Demo:** you show it working in the final demo. You send the requests and run the commands; we may ask you to repeat a step with different inputs. What you show must match the report.

**When the report and the running system disagree, the item fails, even if each one looks good on its own.**

## Technology choices

The tools taught in class are the defaults, not requirements. You may replace any of them if the report justifies it: what you chose, which default it replaces, and why it suits your subsystem better. Wherever an item below names a default tool, your justified alternative takes its place and the same check applies.

| Need | Default (class) | Examples of accepted alternatives |
|---|---|---|
| Message broker | Kafka (Lecture 8) | RabbitMQ, NATS, Redis Streams, Amazon SQS/SNS |
| Containers and deployment | Docker Compose (Lecture 6), Kubernetes (Lecture 10) | Kubernetes instead of Compose, Podman, a serverless platform (Lecture 10) |
| Continuous integration | GitHub Actions (Lecture 9) | GitLab CI, or any CI that runs on every push |
| Metrics and dashboards | Prometheus and Grafana (Lecture 9) | OpenTelemetry with another backend, a hosted service on a free tier |

A justification must compare your choice with the default on at least one concrete property, such as ordering and delivery guarantees, persistence, scaling or cost. "We already knew it" is not enough. Everything must still run locally or on a free tier. Integration needs one broker shared by all groups, so changing the shared broker must be agreed with the other groups first.

## Grading summary

| Criterion | Points | Items | Topics from the classes |
|---|---|---|---|
| Resilience patterns | 2 | 2 x 1 pt | Consumer groups (Lecture 8); replicas, probes and preStop (Lecture 10) |
| Observability patterns | 2 | 2 x 1 pt | Observability patterns (Lecture 7); Prometheus and Grafana (Lecture 9) |
| Architecture | 5 | 5 x 1 pt | Monolith, SOA and microservices (Lecture 2); system operations and decomposition (Lecture 3); service APIs and inter-service communication (Lecture 4); data management and security patterns (Lecture 7) |
| Implementation | 8 | 8 x 1 pt | OpenAPI (Lecture 4); APIs and secrets (Lecture 5); containers (Lecture 6); messaging (Lecture 8); CI (Lecture 9) |
| Integration | 3 | 3 x 1 pt | Integrating services (Lecture 7); deployment patterns and Kubernetes (Lecture 10) |
| **Total** | **20** | **20 items** | |

Every item has a step you show in the demo. Architecture is graded mainly from the report, the other criteria mainly from what you show.

## Resilience patterns (2 points)

- **R1 (1 pt) — First resilience pattern.** The report names the pattern, the failure it protects against (which dependency fails, and how), where it is implemented (pointer), and why this pattern and its settings were chosen. In the demo, you cause that failure (stop a container, kill a pod, slow down a dependency) and the system behaves as the report says.
- **R2 (1 pt) — Second resilience pattern.** Same conditions, for a different pattern that protects against a different failure.

## Observability patterns (2 points)

- **O1 (1 pt) — Application metrics and dashboards (Aula 9).** Every service of your subsystem exposes a `/metrics` endpoint with at least a request counter, an error counter and a latency histogram. Prometheus scrapes all of them. A Grafana dashboard shows request rate, error rate and p95 latency per service, and its JSON is committed to the repository. In the demo, you send traffic (including some failing requests) and show the panels change accordingly.
- **O2 (1 pt) — Second observability pattern.** The report names the pattern, the question it answers for an operator (e.g. "where did this request fail?"), and where it is implemented. In the demo, you use it to answer that question live.

## Architecture (5 points)

Graded from the report, plus one step per item that you show in the demo.

- **A1 (1 pt) — Architecture diagram.** One diagram shows the services of your subsystem, their databases, the gateway, the message broker, and the other groups' services you interact with. Every arrow is labelled as synchronous (the REST endpoint) or asynchronous (the topic name). In the demo, you open the diagram and show that every service on it is running (e.g. with `docker compose ps` or `kubectl get pods`).
- **A2 (1 pt) — Services and their operations (Lecture 3).** For each service, the report lists its operations as commands and queries, names the decomposition patterns used and justifies the service boundaries. In the demo, you run one command and one query from the list and show which service handles each.
- **A3 (1 pt) — Data management (Lecture 7).** Each service owns its database. For every piece of data owned by another service, the report says how you obtain it (API composition, a local copy kept up to date by events, ...) and why. Any operation that changes data in more than one service is explained, or the report argues why none is needed. In the demo, you show one piece of data that comes from another service and how it got there (the call or the event).
- **A4 (1 pt) — Communication (Lecture 4 and 8).** For each interaction between services, the report justifies the choice between a synchronous call and an asynchronous event. For each topic or queue you use, it names the broker, the message key and the consumer group of each consumer (`group_id` in Kafka), and why. In the demo, you show one synchronous call and one event as they happen (in the logs, or with a CLI such as `kcat`).
- **A5 (1 pt) — Security design (Lecture 7).** The report explains how users authenticate, where tokens are validated (gateway, service, or both), which roles exist and which operations each role may call, and at least one alternative you considered. It explains what can go wrong and what you did to mitigate it. In the demo, you log in as two users with different roles and show the role each token carries.

## Implementation (8 points)

- **I1 (1 pt) — Operations work.** Every operation listed in the report is implemented. In the demo we pick 3 operations from the report and you run them through the API; all 3 work.
- **I2 (1 pt) — OpenAPI specification (Lecture 4).** Every service has an OpenAPI file that validates without errors. In the demo, we pick 2 endpoints from the files and you call them on the running service; the paths, status codes and response bodies match the specification.
- **I3 (1 pt) — Security implementation.** In the demo, you send a request without credentials, then a request from a user without the required role, then a valid request that succeeds. Each call presents adequate response codes. This behaviour matches the security design in the report.
- **I4 (1 pt) — Secrets management (Lecture 5).** No password, API key or token appears in the repository or its git history. Secrets are read from environment variables, `.env` is in `.gitignore`, and a committed `.env.example` lists every variable needed to run. In the demo, you run a secret scanner (e.g. `gitleaks`) over the full git history and it finds nothing.
- **I5 (1 pt) — Containers and deployment (Lecture 6 and 10).** Every service has a Dockerfile. In the demo, starting from a fresh clone plus a filled-in `.env`, you start the whole subsystem with a single documented command (`docker compose up` by default), with no manual steps. You then stop and restart it (`docker compose down`, then `up`) and show that data created before is still there: persistent data lives in named volumes (persistent volumes on Kubernetes).
- **I6 (1 pt) — Asynchronous messaging (Lecture 8).** At least one interaction goes through the shared message broker (e.g. Kafka). In the demo, you trigger an action that produces an event and show a consumer in another service reacting to it. Topic or queue names, keys, and consumer groups match the report.
- **I7 (1 pt) — Continuous integration (Lecture 9).** A CI pipeline (GitHub Actions by default) runs on every push and pull request. It runs the tests, fails when coverage is below 50%, and builds the Docker images. The latest commit on `main` has a green run. In the demo, you open that run and one earlier run that failed the gate (a failing test or coverage below 50%).
- **I8 (1 pt) — Project management on GitHub.** Work is tracked in GitHub issues with assignees. Most changes (more than 80%) reach `main` through pull requests. Every group member has commits in the repository, and most commits have messages that say what changed. In the demo, you show the issues and the merged pull requests.

## Integration (3 points)

- **G1 (1 pt) — End-to-end scenario.** The report describes one user scenario that crosses your subsystem and at least one other group's subsystem (e.g. a user buys a ticket for an event at a place, then reviews it), as a numbered sequence of calls and events. In the demo, you run the scenario against the other group's real services, with no mocks.
- **G2 (1 pt) — Shared infrastructure.** External requests reach your services through the shared Gateway, and users are authenticated by the Users service (both owned by Group 4). Events go through the shared message broker. In the demo, you send a request through the Gateway with a token issued by the Users service. Group 4 passes this item when it shows the gateway routing to the services of at least three other groups.
- **G3 (1 pt) — Integrated deployment (Lecture 6/10).** The integrated system (your subsystem and the ones it depends on) starts from one shared configuration: a combined `docker-compose.yml`, or Kubernetes manifests.

## Final demo

Each group has **20 minutes** and runs everything itself. We ask questions during the demo.

1. **Scenario (5 min):** you run the end-to-end scenario from the report.
2. **Checks (10 min):** you show the demo step of each item, in this order:
   - a. Run 3 operations we pick from the report.
   - b. Call 2 endpoints we pick from your OpenAPI files.
   - c. Send a request without a token (`401`) and with the wrong role (`403`).
   - d. Trigger an event and show the consumer react.
   - e. Cause the failure behind each resilience pattern.
   - f. Send traffic and show the dashboard change, then use your second observability pattern.
   - g. Open the latest CI run on `main` and a failed one, then the secret scan, the issues and the pull requests.
   - Walk through the diagram, data, communication and token steps of the Architecture items.
3. **Questions (5 min):** we ask individual members to explain a part of the system they built.

Come with the system already built and the dashboards open. Time spent fixing setup counts against your 20 minutes.
