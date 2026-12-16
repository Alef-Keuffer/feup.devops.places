# Observability runs in production, behind one login, with a public overview

> **Status:** Accepted (2026-12-16). Amends [ADR-0013](./0013-integration-deployment.md) decision 1 and its rejected option "An observability stack in production". Amends [ADR-0012](./0012-resilience-ha-and-log-aggregation.md) where it places the O1, O2, R1 and R2 demos on the local stack.

ADR-0013 kept Prometheus, Loki, Tempo and Grafana on the local stack only. The production `t3.small` had 2 GB, and O1 and O2 were to be shown where we also cause the R1 and R2 failures. The presentation feedback rejected that split. Observing a local copy is pointless, operators want to observe the deployed system, and a deployed component is worth more than a local one. The fixes are due within a week of 2026-12-16. The record `docs/grilling/2026-12-16-deployment-gaps.md` lists every decision and its reasoning.

## Decision

1. **The observability stack runs on the production EC2 instance.**
   - The instance moves from `t3.small` (2 GB) to `c7i-flex.large` (4 GB).
   - The production override stops putting Prometheus, Loki, Tempo and Grafana in the `local-only` profile. RabbitMQ stays local-only, because production uses Group 4's Amazon MQ.
   - Production and local run the same Compose services from the same committed configuration.
   - The local stack keeps its observability services, for I5 and for development.
2. **One Caddy login gates the observability host.**
   - Caddy serves `observability.16-170-80-134.sslip.io` behind `basic_auth`. The bcrypt hash lives in `.env`.
   - Behind the gate, `/` is Grafana with anonymous Viewer, so graders log in only once. `/prometheus/` is the Prometheus UI, served there through `--web.external-url`.
   - The Grafana admin still logs in through Grafana's form to make changes.
   - Graders receive the password only in the Moodle submission text.
3. **The O1 Overview dashboard is also public, as a Grafana shared dashboard on an ungated route.**
4. **A second committed dashboard, Request trace, answers O2's question.** Graders enter a correlation ID, and the dashboard shows that request's Loki logs and Tempo trace side by side. Graders need neither Explore nor an editor role.
5. **Places shows its side of the shared broker.** It counts `places_messages_published_total{type}` and `places_messages_consumed_total{type,result}`. A Messaging (I6) dashboard row shows them next to `places_rabbitmq_connected` and `places_outbox_pending`.
6. **Every dashboard row and panel title starts with its rubric ID,** for example "O1 · p95 latency".
7. **The O1, O2, R1 and R2 demos run on production.**
   - Traffic, including failing requests, goes to the public host.
   - R2 stops and kills a Places replica over ssh.
   - R1 adds an `iptables` rule in the host's `DOCKER-USER` chain that drops Places' traffic to the Amazon MQ endpoint on port 5671. `scripts/demo.sh` adds the rule, and a shell `trap` always removes it.
   - The effects show on production Grafana.
8. **A grader panel on GitHub Pages collects what the report cannot show.**
   - It is deployed by Actions from `Alef-Keuffer/feup.devops.places` and linked from the README, which the mirror carries to the organisation repository.
   - It has one section per rubric item that has a live view. Each section holds a one-line claim, the live view, and a link to the report section.
   - The live views are the embedded public Overview, links into the gated host, API docs built from `openapi.yaml` by Redocly, and the `ci.yml` and `demo-smoke.yml` status badges.
   - It does not copy the report's rubric appendix. It links to it.

## Considered options

- **Keep observability local (ADR-0013).** Rejected by the feedback.
- **Keep the `t3.small` and squeeze the stack with memory limits and short retention.** Rejected. An out-of-memory kill would hit Places during the demo.
- **A second EC2 instance for observability.** Rejected. It means two hosts to deploy and secure, for no gain over a larger single instance.
- **Grafana Cloud's free tier.** Rejected. Production configuration would then differ from the committed local one, and O1 grades the committed dashboard JSON.
- **`m7i-flex.large` (8 GB).** Rejected. It uses credits about twice as fast as `c7i-flex.large`, and 4 GB is enough for this stack.
- **Anonymous Viewer with no gate.** Rejected. Grafana's docs do not say whether an anonymous Viewer can run any query against the data sources, so we assume one can read every log and trace.
- **Shared dashboards for everything, with no gate.** Rejected for Request trace. The docs say "Variables and queries including variables are not supported", and the current docs list Tempo as unsupported. It was accepted for the Overview, because a shared dashboard "can only execute the queries stored on the original dashboard".
- **Exposing Prometheus without a gate.** Rejected. Prometheus has no login, and its query API would be public.
- **Asking Group 4 for Amazon MQ console access.** Rejected. It is Group 4's account. Our own counters show what our subsystem does with the broker.
- **For R1, stopping the broker.** Rejected. Amazon MQ belongs to Group 4, and stopping it would break every group's demo. Keeping R1 on the local stack was also rejected, because it contradicts the feedback.
- **A generated rubric index on the panel.** Rejected. It would duplicate the report's rubric appendix and could drift from it.

## Consequences

- **Cost.** The resize keeps the Elastic IP `16.170.80.134`, so no peer URL changes. It runs after 13:00 on 2026-12-16. Places is down for a few minutes while the instance stops and starts.
- **Credits.** `c7i-flex.large` is Free plan eligible, so it costs no money, but its hours use the account's credits. The account closes when the credits run out, and production goes down with it. Check the balance before the resize. Its hourly price in eu-north-1 was not checked.
- **Exposure.** Production logs and traces are readable by anyone with the gate's password. The public Overview shows only its stored Prometheus and Loki queries. The gate's password is shared with graders, so rotate it after grading.
- **ADR-0012's reasoning shifts.** ADR-0012 chose self-contained failure injection so that demos would not depend on peers. R1 now depends on Group 4's Amazon MQ being up before and after the injected outage. The daily `demo-smoke.yml` rehearsal catches a broken broker before the demo.
- **Iframe embedding needs a Caddy header change.** Grafana's docs do not say whether a shared dashboard can be embedded in an iframe on another site. Grafana 11.5.2 sends `X-Frame-Options: deny` on every page, including the shared one, so a browser refuses to frame it. On the shared routes only, Caddy removes that header and sends `Content-Security-Policy: frame-ancestors https://alef-keuffer.github.io`. A local test on 2026-12-16 showed the shared Overview rendering in an iframe on that origin, and refused on another origin (#192). Grafana's `allow_embedding` setting was not used, because it would let any site frame the gated Grafana too.
- **Sources:**
  - Free plan instance types and credits: <https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-free-tier-usage.html> and <https://aws.amazon.com/free/>, read on 2026-12-16.
  - Shared dashboard limits: <https://grafana.com/docs/grafana/latest/dashboards/share-dashboards-panels/shared-dashboards/> and the v11.5 archive of the same page, read on 2026-12-16.
  - Anonymous access: <https://grafana.com/docs/grafana/latest/setup-grafana/configure-security/configure-authentication/anonymous-auth/>.
