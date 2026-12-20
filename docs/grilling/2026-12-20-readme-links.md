# Grilling record: README links to the report and GitHub Pages (2026-12-20)

Goal: a reader who opens the repository finds the report PDF and the grader panel without hunting. The README links the grader panel only inside a sentence, and never links the report PDF. Each release names its PDF after its tag (`delivery-2-draft-0.3.pdf`), so no PDF URL stays valid from one release to the next.

Vocabulary: see `GLOSSARY.md`, unchanged. Decisions: no ADR, since links are cheap to reverse and no real trade-off was weighed.

## Decisions

1. **The report link is the latest release page**: `https://github.com/Alef-Keuffer/feup.devops.places/releases/latest`. It stays valid across releases and needs no CI change. The reader clicks once more to reach the PDF. We rejected two alternatives. A direct link to a fixed-name PDF (`https://github.com/Alef-Keuffer/feup.devops.places/releases/latest/download/places-report.pdf`) would need `report.yml` to upload a second copy. A link to `https://github.com/Alef-Keuffer/feup.devops.places/releases/download/delivery-2/delivery-2.pdf` is broken until `delivery-2` is tagged.
2. **The README gets a short Links list under its intro**, in place of the "Graders: …" sentence. The grader panel item keeps that sentence's description.
3. **The list has four items**: the grader panel, the report (decision 1), the API docs on Pages (`https://alef-keuffer.github.io/feup.devops.places/api/`) and a CI status badge for `ci.yml`. We left out the org mirror, `FEUP-DevOps-26-27/feup.devops.places`, because it is a copy and graders reach it from the course organization. We also left out the production base URL `https://places.16-170-80-134.sslip.io`. Its root answers `404`, which looks broken. That is by design: the public listener serves only `/venues*` to Bearer-token callers (ADR-0011, ADR-0013), and `/health/*` lives on the internal listener only. The grader panel already shows production.
4. **The grader panel links the report too**, with the same URL as decision 1, next to its link to the Rubric evidence appendix.

## For the README and the grader panel

- `README.md`: replace the "Graders: …" sentence with the Links list from decisions 2 and 3.
- `pages/index.html`: in the intro paragraph, link the report PDF with the decision 1 URL.
