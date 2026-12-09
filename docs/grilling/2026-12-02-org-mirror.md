# Grilling record: mirroring the repository to the course organization (2026-12-02)

Goal: make the repository available under the `FEUP-DevOps-26-27` GitHub organization while keeping `Alef-Keuffer/feup.devops.places` as the working home repository (issues, PRs, labels, and releases).

Vocabulary: see `GLOSSARY.md`, unchanged. Decisions: no ADR, since this is a hosting and mirroring choice rather than an architecture decision.

## Decisions

1. **`Alef-Keuffer/feup.devops.places` stays the home repository.** Issues, PRs, triage labels, and day-to-day work remain in the personal repository. Existing delivery links stay live with no redirect needed.
2. **Rename the empty org repo instead of deleting it.** `FEUP-DevOps-26-27/places` (empty, with existing admin/read permissions for the course org) is renamed to `FEUP-DevOps-26-27/feup.devops.places`. No prior approval is needed.
3. **Automatic mirroring via GitHub Actions and a PAT.** A workflow in `Alef-Keuffer/feup.devops.places` (`.github/workflows/mirror.yml`) pushes branches and tags to `FEUP-DevOps-26-27/feup.devops.places` on every push and delete, authenticating with a personal access token stored as `ORG_MIRROR_TOKEN` in the home repo. (Deploy keys were originally preferred, but are disabled on the `FEUP-DevOps-26-27` org repo.)
4. **CI runs on the org mirror as well.** `.github/workflows/report.yml` is not gated to the home repo, so `delivery-*` tags mirrored to `FEUP-DevOps-26-27/feup.devops.places` also build and publish releases there (subject to org Actions permissions).
5. **Group access.** All four group members (`Alef-Keuffer`, `SergioAlmeida29`, `APimenta4`, `daaniellaleon`) get write access on the org repo (with `Alef-Keuffer` as admin/maintain), and `daaniellaleon` is invited to the `FEUP-DevOps-26-27` organization rather than remaining an outside collaborator.
6. **In-repo URL references deferred.** `README.md` and `report/version.lua` keep pointing to `Alef-Keuffer/feup.devops.places` for now; earlier grilling records stay untouched.
