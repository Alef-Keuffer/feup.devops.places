# Grilling record for pinning G4's shared Compose to Delivery 2 (2026-12-20)

The question was whether
[#168](https://github.com/Alef-Keuffer/feup.devops.places/issues/168) can be
closed. It follows
[#137](https://github.com/Alef-Keuffer/feup.devops.places/issues/137) and
[decision 6 of the integration and demo record](2026-12-15-integration-and-demo.md).

## Facts found

- The `delivery-2` tag does not exist. Only `delivery-2-draft-0.1` to
  `delivery-2-draft-0.3` do. None of #168's acceptance criteria is met.
- Group 4's
  [integration/g5.yaml](https://github.com/FEUP-DevOps-26-27/group4/blob/main/integration/g5.yaml)
  pins Places at `a06593a` (2026-12-15), the interim pin from
  [G4 PR #59](https://github.com/FEUP-DevOps-26-27/group4/pull/59). It is
  99 commits behind `main` on 2026-12-20.
- We have pull access to group4, not push. G4 PR #59 was opened from the fork
  `Alef-Keuffer/group4`. G4 pins other groups by commit SHA too.
- The Delivery 2 deadline is 2026-12-21.

## Decisions

1. #168 cannot be closed now. It stays open until the work below is done.
2. G4 takes no more changes. Tracking `main` from G4's Compose, or bump PRs
   from our CI, would each need G4 to change or merge something, so both are
   out. Places is bumped once, to the `delivery-2` tag's commit.
3. The `delivery-2` tag is published first. The PR to G4 is then opened once,
   from the fork `Alef-Keuffer/group4`, replacing the `g5.yaml` SHA with the
   tag's commit. It keeps the Reviews URL, service names, broker identity and
   listener ports.
4. #168 closes without a G4 merge when all three hold:
   - the fork PR is open;
   - a run of the fork branch's `compose.integration.yaml` shows `g5-places`
     healthy and a Rating refresh reading from `g1-reviews`;
   - the issue records the PR link, the tag's commit, sanitized verification
     evidence, and that G4 has not merged the PR.
