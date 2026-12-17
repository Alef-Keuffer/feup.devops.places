#!/usr/bin/env bash
# Deploys a tagged release of Places to the production EC2 host (ADR-0013 decision 1).
#
# Usage: scripts/deploy.sh <ssh-target> <tag>
#   scripts/deploy.sh ec2-user@places.16-170-80-134.sslip.io delivery-2
#
# Production EC2 host (eu-north-1, Elastic IP 16.170.80.134):
#   - Public host:   https://places.16-170-80-134.sslip.io (G4 AWS Gateway g5Url)
#   - Internal host: https://places-internal.16-170-80-134.sslip.io (G2 and G3 EC2 allowlist)
#   - Observability host: https://observability.16-170-80-134.sslip.io (one Caddy login, ADR-0014)
#
# On the host, it fetches tags in the checkout at $DEPLOY_DIR (default: ~/feup.devops.places),
# checks out <tag> detached, and runs
#   docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build --wait
#   docker compose -f docker-compose.yml -f docker-compose.prod.yml exec -T nginx nginx -s reload
# `--build` rebuilds the Places image from the checked-out tag. `--wait` returns once every
# service is running and the replicas are healthy. Recreated replicas get new IPs, and Nginx
# resolves their names only when it loads its config, so the reload points it at them (#193).
#
# The host needs:
#   - ssh access for <ssh-target> (key in your ssh agent or ~/.ssh/config);
#   - git, Docker and the Compose plugin (v2.24 or later, for `!reset` and `!override`);
#   - a clone of this repository at $DEPLOY_DIR;
#   - $DEPLOY_DIR/.env with the production values of every variable in .env.example,
#     including PROD_RABBITMQ_URL, PROD_REVIEWS_URL, PUBLIC_HOST, INTERNAL_HOST, OBSERVABILITY_HOST,
#     OBSERVABILITY_USER, OBSERVABILITY_PASSWORD_HASH and GRAFANA_ADMIN_PASSWORD (never committed);
#   - inbound TCP 80 and 443 open, so Caddy can obtain certificates and serve both hosts.
set -euo pipefail

# Prints the header comment above.
usage() { awk 'NR > 1 && !/^#/ { exit } NR > 1 { sub(/^# ?/, ""); print }' "$0"; }
if [[ ${1-} == -h || ${1-} == --help ]]; then usage; exit 0; fi
if [[ $# -ne 2 ]]; then usage >&2; exit 2; fi

target=$1
tag=$2
dir=${DEPLOY_DIR:-'~/feup.devops.places'}

# The remote script is quoted here and receives dir and tag as arguments, so neither is re-parsed.
ssh "$target" bash -s -- "$dir" "$tag" <<'REMOTE'
set -euo pipefail
dir=$1
tag=$2
cd "${dir/#\~/$HOME}"
export COMPOSE_FILE=docker-compose.yml:docker-compose.prod.yml
git fetch --tags --force origin
git -c advice.detachedHead=false checkout --detach "refs/tags/$tag"
docker compose up -d --build --wait
docker compose exec -T nginx nginx -s reload
docker compose ps
REMOTE
