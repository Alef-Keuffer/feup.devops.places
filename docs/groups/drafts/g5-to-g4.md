# Group 5 (Places) → Group 4 (Users, Gateway, Broker)

> Draft. Reflects `../../adr/0013-integration-deployment.md` and `../../grilling/2026-12-15-integration-and-demo.md`. Send now; the `g5Url` follows in a short message once Places is deployed.

Hi Group 4,

Thanks for `compose.integration.yaml`. We'll use it as the shared configuration for the integrated deployment, and you'll get a PR from us. Four points:

### 1. `system.logs`: we'd rather not be the log store

Your PR #54 makes `g5-places` the only reader of `system.logs`. We have to decline, for three reasons:

- Storing every group's logs would be a new operation for Places. We froze Places' scope to the operations in our Delivery 1 report, and this isn't one of them.
- A store for the whole system's logs needs its own design (storage, retention, a way to search). That is a real piece of work, and nothing in our grading covers it.
- Our second observability pattern already covers Places' own logs: structured logs with `X-Correlation-Id`, shipped to Loki.

Declining breaks nothing for publishers. While no queue is bound to `system.logs`, the broker drops the records, so no publisher fills a queue or gets a rejection. Two ways forward: G4 reads `system.logs` itself, as the platform owner (your activity log already stores sign-ins and admin actions), or the feature is dropped.

Could you tell us why you picked G5? Our report calls G2's exchange `events` the "Log topic", a name from the course's first diagram, and Places "reads from the Log topic". If that's where it came from: the term means G2's Event messages, not logs.

### 2. A PR to [integration/g5.yaml](https://github.com/FEUP-DevOps-26-27/group4/blob/main/integration/g5.yaml)

We'll open a PR that:
- bumps the pinned commit of `feup.devops.places` to our Delivery 2 tag;
- sets `REVIEWS_URL` so Places reads Ratings from G1 in the integrated stack.

### 3. Your README links our OpenAPI under the wrong repository

It points at `https://github.com/FEUP-DevOps-26-27/places/blob/main/openapi.yaml`. The repository is `FEUP-DevOps-26-27/feup.devops.places`, so the file is `https://github.com/FEUP-DevOps-26-27/feup.devops.places/blob/main/openapi.yaml`.

### 4. `g5Url`

We're deploying Places on EC2 this week. We'll send the HTTPS base URL in a separate message as soon as it's up, for your one-line `cdk.json` change.

Thanks!
Group 5 (Places)
