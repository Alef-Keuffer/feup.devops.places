#!/usr/bin/env bash
# Mechanical checks for Delivery 2 rubric gates (I2, I4, I5, O1, I7, I8).
# Changes nothing; exits 1 if any check fails.
# Usage: check.sh [--self-test]

set -u

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

check_secrets_files() {
  local root=$1
  local fail=0
  if [ ! -f "$root/.env.example" ]; then
    echo "[I4] FAIL: missing .env.example at repo root"
    fail=1
  fi
  if ! (cd "$root" && git check-ignore -q .env 2>/dev/null); then
    echo "[I4] FAIL: .env is not ignored by .gitignore"
    fail=1
  fi
  if (cd "$root" && git ls-files --error-unmatch .env >/dev/null 2>&1); then
    echo "[I4] FAIL: .env is tracked in git"
    fail=1
  fi
  return $fail
}

check_containers() {
  local root=$1
  local fail=0
  if [ ! -f "$root/Dockerfile" ]; then
    echo "[I5] FAIL: missing Dockerfile at repo root"
    fail=1
  fi
  if [ ! -f "$root/docker-compose.yml" ] && [ ! -f "$root/compose.yml" ]; then
    echo "[I5] FAIL: missing docker-compose.yml (or compose.yml) at repo root"
    fail=1
  else
    local compose="$root/docker-compose.yml"
    [ -f "$compose" ] || compose="$root/compose.yml"
    if ! grep -qE '^volumes:' "$compose"; then
      echo "[I5] FAIL: $compose declares no top-level named volumes:"
      fail=1
    fi
  fi
  return $fail
}

check_grafana() {
  local root=$1
  local found
  found=$(find "$root" -maxdepth 4 -type f -name '*.json' \
    \( -path '*grafana*' -o -path '*dashboard*' -o -path '*observability*' -o -path '*monitoring*' \) \
    -not -path '*/node_modules/*' 2>/dev/null | head -n 1)
  if [ -z "$found" ]; then
    echo "[O1] FAIL: no committed Grafana dashboard JSON found"
    return 1
  fi
  return 0
}

check_ci_workflow() {
  local root=$1
  local workflows=()
  local wf
  while IFS= read -r wf; do
    workflows+=("$wf")
  done < <(find "$root/.github/workflows" -maxdepth 1 -type f \( -name '*.yml' -o -name '*.yaml' \) 2>/dev/null)
  if [ "${#workflows[@]}" -eq 0 ]; then
    echo "[I7] FAIL: no GitHub Actions workflows found"
    return 1
  fi
  if ! grep -qiE '(docker build|build-push-action)' "${workflows[@]}" 2>/dev/null; then
    echo "[I7] FAIL: no CI workflow builds the Docker image"
    return 1
  fi
  if ! grep -qiE '(--coverage|test:coverage|\bcoverage\b)' "${workflows[@]}" 2>/dev/null; then
    echo "[I7] FAIL: no CI workflow runs tests with coverage"
    return 1
  fi
  return 0
}

self_test() {
  local repo="$tmp/repo"
  mkdir -p "$repo/.github/workflows" "$repo/observability/grafana"
  (cd "$repo" && git init -q && git config user.email t@t && git config user.name T)
  check_secrets_files "$repo" >/dev/null && { echo "self-test FAIL: missing .env.example passed"; return 1; }
  printf '.env\n' > "$repo/.gitignore"
  printf 'DATABASE_URL=\n' > "$repo/.env.example"
  check_secrets_files "$repo" || { echo "self-test FAIL: valid secrets setup failed"; return 1; }
  check_containers "$repo" >/dev/null && { echo "self-test FAIL: missing Dockerfile passed"; return 1; }
  printf 'FROM node:24-alpine\n' > "$repo/Dockerfile"
  printf 'services:\n  db:\n    image: postgres:17\nvolumes:\n  pgdata:\n' > "$repo/docker-compose.yml"
  check_containers "$repo" || { echo "self-test FAIL: valid containers setup failed"; return 1; }
  check_grafana "$repo" >/dev/null && { echo "self-test FAIL: missing Grafana JSON passed"; return 1; }
  printf '{"title":"Places"}\n' > "$repo/observability/grafana/places-dashboard.json"
  check_grafana "$repo" || { echo "self-test FAIL: valid Grafana JSON failed"; return 1; }
  check_ci_workflow "$repo" >/dev/null && { echo "self-test FAIL: missing CI passed"; return 1; }
  printf 'on: [push, pull_request]\njobs:\n  ci:\n    steps:\n      - run: npx vitest run\n      - run: docker build .\n' > "$repo/.github/workflows/ci.yml"
  check_ci_workflow "$repo" >/dev/null && { echo "self-test FAIL: CI without coverage passed"; return 1; }
  printf 'on: [push, pull_request]\njobs:\n  ci:\n    steps:\n      - run: npx vitest run --coverage\n      - run: docker build .\n' > "$repo/.github/workflows/ci.yml"
  check_ci_workflow "$repo" || { echo "self-test FAIL: valid CI workflow failed"; return 1; }
  echo "self-test ok"
}

[ "${1:-}" = --self-test ] && { self_test; exit; }

root=$(git rev-parse --show-toplevel) || exit 1
cd "$root" || exit 1
status=0

echo "== [I4] Secrets hygiene"
check_secrets_files "$root" || status=1
if command -v gitleaks >/dev/null 2>&1; then
  gitleaks git --no-banner --redact || { echo "[I4] FAIL: gitleaks found secrets in git history"; status=1; }
else
  echo "[I4] WARN: gitleaks not installed locally; install it before the demo to verify git history"
fi

echo "== [I2] OpenAPI lint"
if [ -f openapi.yaml ]; then
  npm run lint:openapi || { echo "[I2] FAIL: openapi.yaml does not lint clean"; status=1; }
else
  echo "[I2] FAIL: missing openapi.yaml"
  status=1
fi

echo "== [I5] Containers and named volumes"
check_containers "$root" || status=1

echo "== [O1] Grafana dashboard JSON"
check_grafana "$root" || status=1

echo "== [I7] CI test, coverage, and Docker build"
check_ci_workflow "$root" || status=1

echo "== [I8] Contributors in git history"
git shortlog -sn --all

echo "== Report consistency paths check"
.agents/skills/consistency-check/check.sh --paths || status=1

[ $status = 0 ] && echo "All Delivery 2 mechanical checks pass."
exit $status
