# Grilling record for deployment gaps (2026-12-16)

The presentation feedback said that running the observability stack only on the
local stack is pointless. Operators want to observe the deployed system, and a
deployed component is worth more than a local one. This revisits
[ADR-0013](../adr/0013-integration-deployment.md), which kept Prometheus, Loki,
Tempo and Grafana out of production, and the
[integration and demo decisions](2026-12-15-integration-and-demo.md).

The fixes are due within a week of 2026-12-16.

## Agreed so far

1. The components the feedback names are Prometheus, Loki, Tempo and Grafana.
   Today they run only on the local stack.
2. The fix is to deploy them to production, not to explain the split better.
3. Grafana is reachable on a third Caddy host. Grafana's own login protects
   it, with the admin password set in `.env` and anonymous access off.
   Prometheus, Loki and Tempo publish no ports.
4. The O1, O2, R1 and R2 demos move to production. Traffic, including failing
   requests, goes to the public host. Failures are caused over ssh on the EC2
   instance. Their effects are shown on the production Grafana.
5. The local stack keeps its observability services for I5 and local
   development. The production override stops moving them to the
   `local-only` profile. RabbitMQ stays local-only, because production uses
   Group 4's Amazon MQ.
6. A new ADR-0014 records the reversal. It amends ADR-0013 decision 1 and its
   rejected option, and ADR-0012 where it places O1, O2, R1 and R2 on the
   local stack.
7. Production moves from `t3.small` (2 GB) to `c7i-flex.large` (4 GB), which
   is Free plan eligible. Its hours draw down the account's credits. The
   account closes when the credits run out, so the remaining balance must be
   checked before the move.
8. A grader panel on GitHub Pages shows what the report cannot: live
   dashboards, API docs and the state of CI and production. It is hosted on
   `Alef-Keuffer/feup.devops.places`, deployed by Actions, and linked from the
   README, which the mirror carries to the organisation repository.
9. The panel does not copy the report's rubric appendix. It links to it.
10. A second committed Grafana dashboard, "Request trace", answers O2's
    question from a link: a correlation ID variable shows that request's logs
    and trace side by side. Graders do not need Explore.
11. Everything graders touch must be easy to use and must map clearly to a
    rubric item.

12. One Caddy login gates the observability host, with the bcrypt hash kept
    in `.env`. Behind it, `/` is Grafana with anonymous Viewer, and
    `/prometheus/` is the Prometheus UI. The Grafana admin still logs in
    through Grafana's form. This replaces decision 3.
13. The O1 Overview dashboard is also a Grafana shared dashboard on an ungated
    route, so the panel shows live charts with no login. Grafana's docs say a
    shared dashboard "can only execute the queries stored on the original
    dashboard". The same docs rule it out for Request trace: "Variables and
    queries including variables are not supported", and current versions list
    Tempo as unsupported. If embedding in an iframe fails, the panel links
    to the dashboard.
14. Graders receive the gate's password in the Moodle submission text only.
    The report is built from the public repository, so it cannot hold it.
15. Prometheus scraping is shown on the gated Prometheus UI and in Grafana.
16. Places counts `places_messages_published_total{type}` and
    `places_messages_consumed_total{type,result}`. A Messaging (I6) dashboard
    row shows our side of Group 4's Amazon MQ. We do not ask Group 4 for
    console access.
17. Every dashboard row, panel title and panel page section starts with its
    rubric ID, for example "O1 · p95 latency". The panel page has one section
    per rubric item with a live view. Each section holds a one-line claim,
    the live view and a link to the report section.

18. R1's broker outage is caused in production by an `iptables` rule in the
    EC2 host's `DOCKER-USER` chain. It drops Places' traffic to Group 4's
    Amazon MQ endpoint on port 5671. Only Places loses the broker, so Groups
    2 and 3 keep working. A `scripts/demo.sh` step adds the rule over ssh,
    and a shell `trap` always removes it on exit. Stopping the broker itself
    is not an option, because it belongs to Group 4 and every group's demo
    uses it.
19. The resize keeps the Elastic IP `16.170.80.134`, so no peer URL changes.
    It runs after 13:00 on 2026-12-16, once that day's presentation is over.
