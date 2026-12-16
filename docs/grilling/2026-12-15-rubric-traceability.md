# Grilling record for Delivery 2 rubric traceability (2026-12-15)

The [grading rubric](../project-grading-rubric.md) asks graders to follow each
item from its justification in the report to the implementation and live demo.
This follows the [integration and demo decisions](2026-12-15-integration-and-demo.md).

## Agreed scope

1. Cover both report and demo gaps. Keep release tagging separate.
2. Plan one independently verifiable GitHub issue per rubric item. Each issue
   covers the affected report sections, evidence links and demo steps together.
3. Give CI (I7) and project management (I8) separate subsections in the
   Integration chapter alongside “Where Places runs”. Point the rubric appendix
   directly to each subsection so graders can find the evidence.
4. For I8, use a reproducible script to calculate the share of changes reaching
   main through PRs, list contributions by member and check issue assignments.
   Include a dated snapshot in the report and rerun the script in the demo.
5. Assign all six issues to Alef Keuffer (`Alef-Keuffer`) with `ready-for-agent`.

## Filed issues

| Item | Evidence to add or strengthen |
|---|---|
| [A1 #173](https://github.com/Alef-Keuffer/feup.devops.places/issues/173) | Show that every service on the architecture diagram is running. |
| [I5 #174](https://github.com/Alef-Keuffer/feup.devops.places/issues/174) | Explain container startup, named volumes and how the demo proves persistence across a restart. |
| [I6 #175](https://github.com/Alef-Keuffer/feup.devops.places/issues/175) | Trace the shared broker interaction to the production scenario and the reactions of Events and Billing. |
| [I7 #176](https://github.com/Alef-Keuffer/feup.devops.places/issues/176) | Document the CI pipeline and show a verified test or coverage gate failure alongside the latest green main run. |
| [I8 #177](https://github.com/Alef-Keuffer/feup.devops.places/issues/177) | Document and reproduce the GitHub project management evidence. |
| [G3 #172](https://github.com/Alef-Keuffer/feup.devops.places/issues/172) | Detect services missing from the integrated deployment against Group 4’s shared Compose configuration. |

## Agreed verification

- A1 and G3 share a check against the services declared in Group 4’s Compose
  configuration. Identify missing or stopped services by name. During the
  diagram walkthrough, check any remaining diagrammed services live.
- I7 links directly to a historical run verified to have failed a test or the
  coverage gate. Open that run and the latest green main run during the demo.
- Each issue requires relevant automated checks, a PDF build for report changes,
  accurate appendix references and verification of affected demo steps before
  closure. Keep #167 as the whole-report consistency check.

## I8 measurement and branch protection

Count each first-parent change on `main` once, including the initial commit.
Count verified PR merges, including squash merges, in the numerator. Use the
entire repository history as the primary figure. Report Delivery 2 separately,
starting after `aaacfc5` (PR #52). Show the counts, revision and date. The
rubric requires strictly more than 80% before rounding.

At `dcd3033`, the full-history figure was 78/98 (79.59%) and Delivery 2 was
51/60 (85%). Three further PR merges without direct changes would bring the
full history to 81/101 (80.20%). Refresh the figures before submission.

The [active ruleset](https://github.com/Alef-Keuffer/feup.devops.places/rules/29625317)
on the source repository’s `main` requires a PR with zero mandatory approvals
so authors can merge their own work after CI passes. It blocks force pushes
and deletion, with no administrator bypass. It requires all four checks from
[`ci.yml`](../../.github/workflows/ci.yml).

- Typecheck & OpenAPI Lint
- Tests & Coverage (Postgres 17)
- Docker Build
- Secret Scan (gitleaks)

Link the public ruleset from the I8 subsection and explain what
it enforces alongside the historical figures. The policy governs future
changes and does not establish how earlier changes reached `main`.
