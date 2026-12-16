#!/bin/sh
# Makes the O1 Overview a Grafana shared dashboard (ADR-0014 decision 3). The access token is fixed,
# so the public URL is known before the rollout and survives a rebuilt Grafana volume.
# Runs inside the Grafana container, which has curl and the admin login in its environment:
#   docker compose -f docker-compose.yml -f docker-compose.prod.yml exec -T grafana sh -s < scripts/share-overview.sh
set -eu
token=2398b82aba1cd004e8066e3d955395d3 # gitleaks:allow (a public URL by design)
api=http://localhost:3000/api/dashboards/uid/places-overview/public-dashboards
auth="$GF_SECURITY_ADMIN_USER:$GF_SECURITY_ADMIN_PASSWORD"

current=$(curl -s -u "$auth" "$api")
case "$current" in
  *"\"accessToken\":\"$token\""*'"isEnabled":true'*) ;;
  # Not shared yet. If it is shared under another token or paused, Grafana refuses and the script fails with its message.
  *) curl -s --fail-with-body -u "$auth" -H 'Content-Type: application/json' -X POST "$api" \
       -d "{\"isEnabled\":true,\"share\":\"public\",\"accessToken\":\"$token\"}" >/dev/null ;;
esac
echo "${GF_SERVER_ROOT_URL%/}/public-dashboards/$token"
