#!/usr/bin/env bash
# The final demo's runbook as code (record decision 4, docs/grilling/2026-12-15-integration-and-demo.md).
#
#   demo.sh plan       print the runbook, in the rubric's demo order
#   demo.sh rehearse   run every step marked safe to repeat
#   demo.sh <step>     run one step
#
# Each step runs on one stack, takes its URLs from that stack, and refuses to run when the stack is down.
# Stack URLs (override with the environment):
#   local       DEMO_LOCAL_PUBLIC_URL (default http://localhost:8080) and
#               DEMO_LOCAL_INTERNAL_URL (default http://localhost:8081); both must answer
#   prod        DEMO_PROD_URL (no default until the production hosts exist)
#   integrated  DEMO_INTEGRATED_URL (no default)
# The local steps also read:
#   DEMO_VENUE_MANAGER_TOKEN  a token with the venue-manager role, from G4's POST /users/login
#   DEMO_WRONG_ROLE_TOKEN     a token without it (G4's `client` role), for the security step
#   DEMO_LOCAL_RABBITMQ_URL   the broker's management API (default http://localhost:15672), logged in as
#                             RABBITMQ_USER and RABBITMQ_PASSWORD (default places, as in .env.example)
# The ci step needs gh (logged in) and gitleaks; the compose step runs docker compose in this checkout.
# Works with macOS's bash 3.2: no associative arrays, no mapfile.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
LOCAL_PUBLIC_URL=${DEMO_LOCAL_PUBLIC_URL:-http://localhost:8080}
LOCAL_INTERNAL_URL=${DEMO_LOCAL_INTERNAL_URL:-http://localhost:8081}
LOCAL_RABBITMQ_URL=${DEMO_LOCAL_RABBITMQ_URL:-http://localhost:15672}
PROD_URL=${DEMO_PROD_URL:-}
INTEGRATED_URL=${DEMO_INTEGRATED_URL:-}

# The one table of steps, in the rubric's demo order (docs/project-grading-rubric.md, "Final demo").
# safe=yes: the step changes nothing it can't undo, so `rehearse` runs it.
# Steps still marked "pending" are added by later tickets of #57; they stay safe=no until written.
# `health` is the framework's own check that the local stack answers; it demonstrates no rubric item.
#  step           stack       item      safe  what it runs
STEPS='
scenario        prod        G1,G2     no    pending: end-to-end scenario through the AWS Gateway
health          local       -         yes   GET internal /health/live answers 200 {"status":"ok"}
ops             local       I1,A2     no    submitVenue, getVenue, requestBooking, checkAvailability
compose         local       I5        no    on a fresh clone: docker compose down, up; a Venue made before is kept
openapi         local       I2        yes   searchVenues and getVenue of no Venue; each answered status is in openapi.yaml
security        local       I3        no    POST /venues: no token 401, wrong role 403, venue-manager 201
event           local       I6,A4     no    publish EventCancelled; the Places consumer removes the Booking
r1              local       R1        no    pending: cause the failure behind the first resilience pattern
r2              local       R2        no    pending: cause the failure behind the second resilience pattern
traffic         local       O1        no    pending: send traffic and show the dashboard change
o2              local       O2        no    pending: use the second observability pattern
ci              local       I7,I4,I8  yes   latest and failed CI runs, gitleaks over all history, issues, merged PRs
diagram         local       A1        no    pending: open the diagram, show every service running
data            local       A3        no    pending: the cached Rating from G1 and how it arrived
communication   local       A4        no    pending: one synchronous call and one event as they happen
tokens          local       A5        no    pending: two users, two roles, the role each token carries
integrated      integrated  G3        no    pending: docker compose ps on the shared compose.integration.yaml
'

die() { echo "demo.sh: $*" >&2; exit 1; }

rows() { printf '%s\n' "$STEPS" | sed '/^[[:space:]]*$/d'; }

# Prints the row of one step, or fails.
row() { rows | awk -v s="$1" '$1 == s { print; found = 1 } END { exit !found }'; }

# Fails, naming the stack, unless the stack answers HTTP at each of its URLs.
require_stack() {
  local stack=$1 urls url
  case $stack in
    local) urls="$LOCAL_PUBLIC_URL/ $LOCAL_INTERNAL_URL/health/live" ;;
    prod) urls=$PROD_URL ;;
    integrated) urls=$INTEGRATED_URL ;;
    *) die "unknown stack '$stack'" ;;
  esac
  [ -n "$urls" ] || die "stack '$stack' is not up: its URL is not set (see the header of scripts/demo.sh)"
  for url in $urls; do
    curl -s -o /dev/null --max-time 5 "$url" || die "stack '$stack' is not up: nothing answers at $url"
  done
}

# expect METHOD URL STATUS BODY [CURL_ARGS...]: fails loudly unless the response has STATUS and its body
# contains BODY. Leaves the body in $RESPONSE.
# Tokens and the broker password go on curl's command line: fine on the presenter's own machine.
expect() {
  local method=$1 url=$2 status=$3 body=$4 out actual_status actual_body
  shift 4
  out=$(curl -s --max-time 10 -X "$method" -w '\n%{http_code}' "$@" "$url") || die "$method $url: no response"
  actual_status=${out##*$'\n'}
  actual_body=${out%$'\n'*}
  echo "  $method $url -> $actual_status"
  if [ "$actual_status" != "$status" ] || [[ "$actual_body" != *"$body"* ]]; then
    {
      echo "FAIL $method $url"
      echo "  expected: $status $body"
      echo "  actual:   $actual_status $actual_body"
    } >&2
    exit 1
  fi
  RESPONSE=$actual_body
  STATUS=$actual_status
}

# Prints the value of a token variable, or fails naming it.
token() {
  local value=${!1:-}
  [ -n "$value" ] || die "set $1 (see the header of scripts/demo.sh)"
  printf '%s' "$value"
}

uuid() { node -e 'console.log(crypto.randomUUID())'; }

# The top-level "id" of the JSON object in $RESPONSE.
response_id() { RESPONSE=$RESPONSE node -e 'console.log(JSON.parse(process.env.RESPONSE).id ?? "")'; }

# spec_lists PATH METHOD STATUS: fails unless openapi.yaml lists STATUS for METHOD on PATH.
spec_lists() {
  awk -v p="  $1:" -v m="    $2:" -v s="        '$3':" '
    $0 == p { inpath = 1; next }
    /^[^ ]/ || /^  [^ ]/ { inpath = 0 }
    inpath && $0 == m { inop = 1; next }
    /^    [^ ]/ { inop = 0 }
    inpath && inop && $0 == s { found = 1 }
    END { exit !found }' "$ROOT/openapi.yaml" || die "openapi.yaml lists no $3 for $2 $1"
  echo "  openapi.yaml lists $3 for $2 $1"
}

VENUE='{"name":"Demo Hall","address":{"street":"Rua de Passos Manuel 137","postalCode":"4000-385","city":"Porto"},"coordinates":{"latitude":41.15,"longitude":-8.6},"capacity":500,"area":800,"pricePerDay":"1500.00","type":"auditorium","images":[],"equipment":[],"rooms":[]}'

# submitVenue as the Venue Manager; leaves the Venue's id in $VENUE_ID.
submit_venue() {
  local vm
  vm=$(token DEMO_VENUE_MANAGER_TOKEN)
  expect POST "$LOCAL_PUBLIC_URL/venues" 201 '"venueManagerId"' \
    -H "authorization: Bearer $vm" -H 'content-type: application/json' --data "$VENUE"
  VENUE_ID=$(response_id)
  [ -n "$VENUE_ID" ] || die "submitVenue answered no id"
}

# requestBooking for a new Event, as Events on the internal listener; leaves the Event's id in $EVENT_ID.
request_booking() {
  EVENT_ID=$(uuid)
  expect POST "$LOCAL_INTERNAL_URL/bookings" 201 '"amount"' -H 'x-service-name: events' -H 'content-type: application/json' \
    --data "{\"eventId\":\"$EVENT_ID\",\"promoterId\":\"$(uuid)\",\"venueId\":\"$VENUE_ID\",\"firstDay\":\"2030-06-10\",\"lastDay\":\"2030-06-11\"}"
}

step_health() { expect GET "$LOCAL_INTERNAL_URL/health/live" 200 '{"status":"ok"}'; }

step_ops() {
  local vm
  vm=$(token DEMO_VENUE_MANAGER_TOKEN)
  submit_venue
  expect GET "$LOCAL_INTERNAL_URL/venues/$VENUE_ID" 200 "\"id\":\"$VENUE_ID\"" -H 'x-service-name: events'
  request_booking
  expect GET "$LOCAL_PUBLIC_URL/venues/$VENUE_ID/availability?firstDay=2030-06-10&lastDay=2030-06-12" 200 \
    '"takenDays":["2030-06-10"' -H "authorization: Bearer $vm"
}

# I5: run from a fresh clone started with a single `docker compose up`; down and up keep the data.
step_compose() {
  submit_venue
  (cd "$ROOT" && docker compose down && docker compose up -d --wait) || die "docker compose down/up failed"
  local i
  for i in $(seq 30); do
    curl -s -o /dev/null --max-time 2 "$LOCAL_INTERNAL_URL/health/live" && break
    sleep 1
  done
  expect GET "$LOCAL_INTERNAL_URL/venues/$VENUE_ID" 200 "\"id\":\"$VENUE_ID\"" -H 'x-service-name: events'
}

# Each answered status must be one openapi.yaml lists for the operation; bodies are checked by their fields.
step_openapi() {
  expect GET "$LOCAL_INTERNAL_URL/venues" 200 '[' -H 'x-service-name: events'
  spec_lists /venues get "$STATUS"
  expect GET "$LOCAL_INTERNAL_URL/venues/$(uuid)" 404 '"status":404' -H 'x-service-name: events'
  spec_lists '/venues/{venueId}' get "$STATUS"
  [[ $RESPONSE == *'"type":'* && $RESPONSE == *'"title":'* ]] || die "getVenue's 404 is not a Problem: $RESPONSE"
}

step_security() {
  local wrong
  wrong=$(token DEMO_WRONG_ROLE_TOKEN)
  token DEMO_VENUE_MANAGER_TOKEN >/dev/null
  expect POST "$LOCAL_PUBLIC_URL/venues" 401 '"status":401' -H 'content-type: application/json' --data "$VENUE"
  expect POST "$LOCAL_PUBLIC_URL/venues" 403 '"status":403' \
    -H "authorization: Bearer $wrong" -H 'content-type: application/json' --data "$VENUE"
  submit_venue
}

# Plays G2: publishes EventCancelled on `events`; Places' queue g5.event-cancelled removes the Booking.
step_event() {
  submit_venue
  request_booking
  expect GET "$LOCAL_INTERNAL_URL/bookings?eventId=$EVENT_ID" 200 "\"eventId\":\"$EVENT_ID\"" -H 'x-service-name: events'
  local message i
  message="{\"messageId\":\"$(uuid)\",\"type\":\"EventCancelled\",\"occurredAt\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"schemaVersion\":1,\"payload\":{\"eventId\":\"$EVENT_ID\"}}"
  expect POST "$LOCAL_RABBITMQ_URL/api/exchanges/%2F/events/publish" 200 '"routed":true' \
    -u "${RABBITMQ_USER:-places}:${RABBITMQ_PASSWORD:-places}" -H 'content-type: application/json' \
    --data "{\"properties\":{\"content_type\":\"application/json\"},\"routing_key\":\"EventCancelled\",\"payload\":\"${message//\"/\\\"}\",\"payload_encoding\":\"string\"}"
  for i in $(seq 20); do
    [ "$(curl -s --max-time 2 -H 'x-service-name: events' "$LOCAL_INTERNAL_URL/bookings?eventId=$EVENT_ID")" = '[]' ] && break
    sleep 0.5
  done
  expect GET "$LOCAL_INTERNAL_URL/bookings?eventId=$EVENT_ID" 200 '[]' -H 'x-service-name: events'
}

step_ci() {
  local run issues prs
  # I7: the latest run on main is green.
  run=$(gh run list --workflow ci.yml --branch main --limit 1 --json databaseId,conclusion \
    --jq '.[0] | select(.conclusion == "success") | .databaseId') || die "gh could not list the CI runs"
  [ -n "$run" ] || die "the latest CI run on main is not green"
  gh run view "$run" || die "gh could not open run $run"
  # ci.yml is the gate: a failed run is a failing test, coverage below 50%, lint or the secret scan.
  run=$(gh run list --workflow ci.yml --status failure --limit 1 --json databaseId --jq '.[0].databaseId // empty') ||
    die "gh could not list the CI runs"
  [ -n "$run" ] || die "no failed CI run"
  gh run view "$run" || die "gh could not open run $run"
  command -v gitleaks >/dev/null || die "gitleaks is not installed"
  (cd "$ROOT" && gitleaks git --no-banner --redact) || die "the secret scan found a secret in the git history"
  issues=$(gh issue list --state all --limit 10) || die "gh could not list the issues"
  [ -n "$issues" ] || die "no issues"
  echo "$issues"
  prs=$(gh pr list --state merged --limit 10) || die "gh could not list the pull requests"
  [ -n "$prs" ] || die "no merged pull requests"
  echo "$prs"
}

run_step() {
  local name=$1 r stack
  r=$(row "$name") || die "unknown step '$name' (see: demo.sh plan)"
  stack=$(echo "$r" | awk '{ print $2 }')
  echo "RUN $name ($stack)"
  require_stack "$stack"
  if declare -F "step_$name" >/dev/null; then
    "step_$name"
  else
    die "step '$name' is not written yet"
  fi
  echo "PASS $name"
}

case ${1:-plan} in
  plan)
    printf '%-15s %-11s %-9s %-5s %s\n' STEP STACK ITEM SAFE 'WHAT IT RUNS'
    rows | while read -r name stack item safe what; do
      printf '%-15s %-11s %-9s %-5s %s\n' "$name" "$stack" "$item" "$safe" "$what"
    done
    ;;
  rehearse)
    for name in $(rows | awk '$4 == "yes" { print $1 }'); do run_step "$name"; done
    ;;
  *) run_step "$1" ;;
esac
