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
# The local resilience and observability steps (r1, r2, traffic, o2) also use Docker Compose on this
# repository's docker-compose.yml, jq, uuidgen, DEMO_LOCAL_LOKI_URL (default http://localhost:3100) and
# DEMO_LOCAL_GRAFANA_URL (default http://localhost:3000).
# Works with macOS's bash 3.2: no associative arrays, no mapfile.
set -euo pipefail

LOCAL_PUBLIC_URL=${DEMO_LOCAL_PUBLIC_URL:-http://localhost:8080}
LOCAL_INTERNAL_URL=${DEMO_LOCAL_INTERNAL_URL:-http://localhost:8081}
PROD_URL=${DEMO_PROD_URL:-}
INTEGRATED_URL=${DEMO_INTEGRATED_URL:-}
LOCAL_LOKI_URL=${DEMO_LOCAL_LOKI_URL:-http://localhost:3100}
LOCAL_GRAFANA_URL=${DEMO_LOCAL_GRAFANA_URL:-http://localhost:3000}
ROOT=$(cd "$(dirname "$0")/.." && pwd)

# The one table of steps, in the rubric's demo order (docs/project-grading-rubric.md, "Final demo").
# safe=yes: the step changes nothing it can't undo, so `rehearse` runs it.
# Steps still marked "pending" are added by later tickets of #57; they stay safe=no until written.
# `health` is the framework's own check that the local stack answers; it demonstrates no rubric item.
#  step           stack       item      safe  what it runs
STEPS='
scenario        prod        G1,G2     no    pending: end-to-end scenario through the AWS Gateway
health          local       -         yes   GET internal /health/live answers 200 {"status":"ok"}
ops             local       I1,A2     no    pending: 3 operations picked from the report
openapi         local       I2        no    pending: 2 endpoints picked from openapi.yaml
security        local       I3        no    pending: no token 401, wrong role 403, valid 2xx
event           local       I6        no    pending: trigger an event and show the consumer react
r1              local       R1        no    stop RabbitMQ: a Booking still answers 201, waits in the outbox, flushes on restart
r2              local       R2        no    kill, then stop, places-1 under load: every request answers 200
traffic         local       O1        no    send 2xx, 401, 403 and 404 requests for the Grafana panels
o2              local       O2        no    book with an X-Correlation-Id, find its log lines in Loki
ci              local       I7,I4,I8  no    pending: CI runs, secret scan, issues and pull requests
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

# expect METHOD URL STATUS BODY: fails loudly unless the response has STATUS and its body contains BODY.
expect() {
  local method=$1 url=$2 status=$3 body=$4 out actual_status actual_body
  out=$(curl -s --max-time 10 -X "$method" -w '\n%{http_code}' "$url") || die "$method $url: no response"
  actual_status=${out##*$'\n'}
  actual_body=${out%$'\n'*}
  if [ "$actual_status" != "$status" ] || [[ "$actual_body" != *"$body"* ]]; then
    {
      echo "FAIL $method $url"
      echo "  expected: $status $body"
      echo "  actual:   $actual_status $actual_body"
    } >&2
    exit 1
  fi
}

step_health() { expect GET "$LOCAL_INTERNAL_URL/health/live" 200 '{"status":"ok"}'; }

# --- Resilience and observability (R1, R2, O1, O2), as ADR-0012 and the report's Resilience and Observability chapters describe them.

compose() { docker compose -f "$ROOT/docker-compose.yml" "$@"; }

# Fails unless this repository's Compose project runs the services r1 and r2 stop, so they never
# stop a container of any other stack.
require_local_containers() {
  local running service
  running=$(compose ps --status running --services 2>/dev/null) || die "cannot list the local Compose stack in $ROOT (is Docker running?)"
  for service in postgres rabbitmq places-1 places-2 nginx; do
    printf '%s\n' "$running" | grep -qx "$service" || die "local service '$service' is not running (run: docker compose up -d)"
  done
}

# until_true SECONDS WHAT COMMAND...: reruns COMMAND every second until it succeeds, or fails naming WHAT.
until_true() {
  local seconds=$1 what=$2 i
  shift 2
  for ((i = 0; i < seconds; i++)); do
    if "$@"; then return 0; fi
    sleep 1
  done
  die "timed out after ${seconds}s waiting for $what"
}

# Runs SQL from stdin in the local PostgreSQL, printing bare values.
sql() { compose exec -T postgres sh -c 'psql -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'; }

uuid() { uuidgen | tr '[:upper:]' '[:lower:]'; }

# call STATUS METHOD URL [CURL_ARGS...]: fails loudly unless the request answers STATUS.
call() {
  local want=$1 method=$2 url=$3 out
  shift 3
  out=$(curl -s --max-time 10 -X "$method" -w '\n%{http_code}' "$@" "$url") || die "$method $url: no response"
  [ "${out##*$'\n'}" = "$want" ] || die "$method $url answered ${out##*$'\n'}, expected $want: ${out%$'\n'*}"
}

# Inserts a Venue straight into the local PostgreSQL and prints its id: submitting one through the API
# needs a Venue Manager's token from G4.
seed_venue() {
  local id
  id=$(uuid)
  sql >/dev/null <<SQL || die "could not insert a demo Venue"
INSERT INTO venue (id, venue_manager_id, name, street, postal_code, city, latitude, longitude,
                   capacity, area, price_per_day, type, images, equipment, rooms)
VALUES ('$id', '$(uuid)', 'Demo hall', 'Rua do Demo 1', '4000-001', 'Porto', 41.15, -8.61,
        100, 250, 500.00, 'auditorium', '[]', '[]', '[]');
SQL
  echo "$id"
}

# book CORRELATION_ID VENUE_ID: books the Venue as Events does, carrying the correlation id.
book() {
  call 201 POST "$LOCAL_INTERNAL_URL/bookings" -H 'X-Service-Name: events' -H 'Content-Type: application/json' \
    -H "X-Correlation-Id: $1" \
    -d "{\"eventId\":\"$(uuid)\",\"promoterId\":\"$(uuid)\",\"venueId\":\"$2\",\"firstDay\":\"2027-03-01\",\"lastDay\":\"2027-03-02\"}"
  echo "  POST /bookings with X-Correlation-Id: $1 answered 201"
}

# The value of a Places metric, from whichever replica Nginx picks.
metric() { curl -s --max-time 5 "$LOCAL_INTERNAL_URL/metrics" | awk -v m="$1" '$1 == m { print $2 }'; }
metric_is() { [ "$(metric "$1")" = "$2" ]; }
metric_positive() { [ "$(metric "$1")" -gt 0 ] 2>/dev/null; }

# Succeeds when /health/ready answers 200 with the given RabbitMQ state.
rabbitmq_is() { curl -sf --max-time 5 "$LOCAL_INTERNAL_URL/health/ready" | grep "\"rabbitmq\":\"$1\"" >/dev/null; }

container() { compose ps -aq "$1"; }
state_is() { [ "$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' "$(container "$1")")" = "$2" ]; }
healthy() { [ "$(docker inspect -f '{{.State.Health.Status}}' "$(container "$1")")" = healthy ]; }
# logs_have SERVICE SINCE TEXT: the service logged TEXT since the time SINCE.
logs_have() { compose logs --no-log-prefix --since "$2" "$1" 2>/dev/null | grep -F "$3" >/dev/null; }

# The address of the PostgreSQL client holding the outbox relay's advisory lock
# (pg_try_advisory_lock(hashtext('places_outbox_relay')), src/messaging/outbox-relay.ts).
relay_lock_holder() {
  echo "SELECT host(a.client_addr) FROM pg_locks l JOIN pg_stat_activity a USING (pid)
        WHERE l.locktype = 'advisory' AND l.granted
          AND l.objid = (hashtext('places_outbox_relay')::bigint & 4294967295)::oid;" | sql
}
address() { docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$(container "$1")"; }
relay_lock_held_by() { [ "$(relay_lock_holder)" = "$(address "$1")" ]; }

# load N: sends N requests to GET /venues through Nginx, 0.1 s apart, and prints a count per status.
load() {
  local i
  for ((i = 0; i < $1; i++)); do
    curl -s -o /dev/null --max-time 5 -w '%{http_code}\n' -H 'X-Service-Name: events' "$LOCAL_INTERNAL_URL/venues" || true
    sleep 0.1
  done | sort | uniq -c
}

# under_load ACTION...: runs ACTION one second into 40 requests, and fails unless every request answered 200.
under_load() {
  local counts
  counts=$({ sleep 1 && "$@" >/dev/null 2>&1 || echo "1 action-failed"; } & load 40)
  case $counts in *action-failed*) die "'$*' failed" ;; esac
  echo "  requests during '$*':" $counts
  printf '%s\n' "$counts" | awk '$2 != "200" { bad = 1 } END { exit bad }' || die "a request failed during '$*'"
}

restart_places_1() {
  compose start places-1 >/dev/null 2>&1 || die 'could not start places-1'
  until_true 90 'places-1 to be healthy again' healthy places-1
}

step_r1() {
  require_local_containers
  local venue cid
  venue=$(seed_venue)
  cid=demo-outage-$(date +%s)
  trap 'compose start rabbitmq >/dev/null 2>&1' EXIT
  echo '  docker compose stop rabbitmq'
  compose stop rabbitmq >/dev/null 2>&1 || die 'could not stop rabbitmq'
  until_true 30 '/health/ready to report RabbitMQ degraded' rabbitmq_is degraded
  echo '  /health/ready answers 200 with "rabbitmq":"degraded"'
  book "$cid" "$venue"
  until_true 15 'places_outbox_pending above 0' metric_positive places_outbox_pending
  metric_is places_rabbitmq_connected 0 || die 'places_rabbitmq_connected is not 0 while RabbitMQ is down'
  echo "  places_outbox_pending $(metric places_outbox_pending), places_rabbitmq_connected 0"
  until_true 30 "Loki to hold the Booking's outbox line" loki_has "$cid" 'Wrote outbox message'
  ! loki_has "$cid" 'Published outbox message' || die "$cid was published while RabbitMQ was down"
  echo "  Loki has 'Wrote outbox message' for $cid and no 'Published outbox message'"
  echo '  docker compose start rabbitmq'
  compose start rabbitmq >/dev/null 2>&1 || die 'could not start rabbitmq'
  trap - EXIT
  until_true 90 'the outbox to flush' metric_is places_outbox_pending 0
  until_true 30 '/health/ready to report RabbitMQ up' rabbitmq_is up
  until_true 30 'places_rabbitmq_connected to be 1' metric_is places_rabbitmq_connected 1
  until_true 30 "Loki to hold the published message of $cid" loki_has "$cid" 'Published outbox message'
  echo "  places_outbox_pending 0, places_rabbitmq_connected 1, and Loki has 'Published outbox message' for $cid"
  echo "  Grafana: $LOCAL_GRAFANA_URL/d/places-overview?var-correlation_id=$cid"
}

step_r2() {
  require_local_containers
  trap 'compose start places-1 >/dev/null 2>&1' EXIT
  local since before
  before=$(relay_lock_held_by places-1 && echo places-1 || echo places-2)
  under_load compose kill places-1
  state_is places-1 'exited 137' || die 'places-1 did not exit 137 after docker kill'
  until_true 15 'places-2 to hold the outbox relay lock' relay_lock_held_by places-2
  echo "  places-1 exited 137 and stays down (a manual kill skips restart: on-failure)"
  echo "  places-2 holds the outbox relay lock (before the kill: $before)"
  restart_places_1
  since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  under_load compose stop places-1
  state_is places-1 'exited 0' || die 'places-1 did not exit 0 after docker stop'
  logs_have places-1 "$since" 'Received shutdown signal; draining Places' || die 'places-1 logged no graceful shutdown'
  echo '  places-1 drained and exited 0'
  restart_places_1
  trap - EXIT
  echo '  places-1 is healthy again'
}

step_traffic() {
  local i
  for ((i = 0; i < 30; i++)); do call 200 GET "$LOCAL_INTERNAL_URL/venues" -H 'X-Service-Name: events'; done
  for ((i = 0; i < 10; i++)); do
    call 401 GET "$LOCAL_PUBLIC_URL/venues"
    call 403 GET "$LOCAL_INTERNAL_URL/bookings?eventId=$(uuid)" -H 'X-Service-Name: tickets'
    call 404 GET "$LOCAL_INTERNAL_URL/no-such-route" -H 'X-Service-Name: events'
  done
  echo '  sent 30 x 200 (GET /venues), 10 x 401 (no token), 10 x 403 (tickets on /bookings), 10 x 404'
  echo "  Grafana: $LOCAL_GRAFANA_URL/d/places-overview, panels Request Rate, Error Rate (4xx / 5xx), p95 Latency"
}

# The lines Loki holds for a correlation id, oldest first, as "replica  message".
loki_lines() {
  curl -s -G --max-time 10 "$LOCAL_LOKI_URL/loki/api/v1/query_range" \
    --data-urlencode "query={application=\"places\"} |= \"$1\"" --data-urlencode since=1h --data-urlencode limit=100 |
    jq -r '[.data.result[] | .stream.replica as $r | .values[] | [.[0], $r, (.[1] | fromjson? // {} | .msg // .message // "?")]]
           | sort_by(.[0]) | .[] | "\(.[1])  \(.[2])"'
}
loki_has() { loki_lines "$1" | grep -F "$2" >/dev/null; }

step_o2() {
  local venue cid
  venue=$(seed_venue)
  cid=demo-$(date +%s)
  book "$cid" "$venue"
  until_true 30 "Loki to hold the published message of $cid" loki_has "$cid" 'Published outbox message'
  loki_has "$cid" 'Wrote outbox message' || die "Loki has no 'Wrote outbox message' line for $cid"
  echo "  Loki, {application=\"places\"} |= \"$cid\":"
  loki_lines "$cid" | sed 's/^/    /'
  echo "  Grafana: $LOCAL_GRAFANA_URL/d/places-overview?var-correlation_id=$cid"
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
