#!/usr/bin/env bash
# The final demo's runbook as code (record decision 4, docs/grilling/2026-12-15-integration-and-demo.md).
#
#   demo.sh setup              save demo accounts in macOS Keychain
#   demo.sh plan               print the runbook, in the rubric's demo order
#   demo.sh rehearse [stack]   run every step marked safe to repeat (optionally for one stack)
#   demo.sh <step>             run one step
#
# Each step runs on one stack, takes its URLs from that stack, and refuses to run when that stack is down.
# Stack URLs (override with the environment):
#   local       DEMO_LOCAL_PUBLIC_URL (default http://localhost:8080) and
#               DEMO_LOCAL_INTERNAL_URL (default http://localhost:8081); both must answer
#   prod        DEMO_PROD_URL (default: G4's live AWS Gateway; set it empty to mark the stack down)
#               routes /users/login, /venues (Places), /events & /promoters (G2),
#               /venue-charges (G3 Billing), and /ratings (G1 Reviews)
#   integrated  DEMO_INTEGRATED_URL (default http://localhost:8080, G4's Gateway; set it empty to mark the
#               stack down) and the containers of
#               G4's Compose project dcn-integration in DEMO_GROUP4_DIR (default ../group4 beside this repo)
# Other services the steps call:
#   DEMO_REVIEWS_URL         G1 Reviews (default: the REVIEWS_URL that container places-1 runs with)
#   DEMO_RATED_VENUE_ID      optional Venue id whose cached G1 Rating `scenario` must verify
#   DEMO_USERS_URL           G4's Gateway in front of the Users service (default: the live AWS Gateway)
#   DEMO_VENUE_MANAGER_EMAIL, DEMO_VENUE_MANAGER_PASSWORD, DEMO_PROMOTER_EMAIL, DEMO_PROMOTER_PASSWORD
#                            optional overrides for the saved G4 accounts
#   DEMO_VENUE_MANAGER_TOKEN a token with the venue-manager role, from G4's POST /users/login
#   DEMO_WRONG_ROLE_TOKEN    a token without it (G4's `client` role), for the security step
#   DEMO_LOCAL_RABBITMQ_URL  the local broker's management API (default http://localhost:15672), with
#                            DEMO_RABBITMQ_USER and DEMO_RABBITMQ_PASSWORD (default places, as .env.example)
#   DEMO_EVENT_TIMEOUT       seconds to wait for an event (default 10)
# The production resilience and observability steps (r1, r2, traffic, o2, ADR-0014 decision 7) also use
#   DEMO_PROD_PLACES_URL     Places' own public host (default https://places.16-170-80-134.sslip.io)
#   DEMO_PROD_GRAFANA_URL    the gated observability host (default https://observability.16-170-80-134.sslip.io)
#   DEMO_PROD_SSH            the ssh target on the EC2 host (default ec2-user@places.16-170-80-134.sslip.io;
#                            key in your ssh agent or ~/.ssh/config; r1 needs passwordless sudo there), with
#   DEMO_PROD_DIR            its deploy checkout (default ~/feup.devops.places, as scripts/deploy.sh)
# The ci step needs gh (logged in), jq and gitleaks, and a full clone holding GitHub's main (run git fetch);
#   it runs DEMO_PM_EVIDENCE (default scripts/pm-evidence.sh) for I8. The compose step runs docker compose
#   in this checkout.
# Works with macOS's bash 3.2: no associative arrays, no mapfile.
set -euo pipefail

LOCAL_PUBLIC_URL=${DEMO_LOCAL_PUBLIC_URL:-http://localhost:8080}
LOCAL_INTERNAL_URL=${DEMO_LOCAL_INTERNAL_URL:-http://localhost:8081}
GATEWAY=https://lo3ybtubmd.execute-api.eu-north-1.amazonaws.com
PROD_URL=${DEMO_PROD_URL-$GATEWAY}
INTEGRATED_URL=${DEMO_INTEGRATED_URL-http://localhost:8080}
USERS_URL=${DEMO_USERS_URL:-$GATEWAY}
RABBITMQ_URL=${DEMO_LOCAL_RABBITMQ_URL:-http://localhost:15672}
RABBITMQ_USER=${DEMO_RABBITMQ_USER:-places}
RABBITMQ_PASSWORD=${DEMO_RABBITMQ_PASSWORD:-places}
DEMO_QUEUE=g5.demo.communication
EVENT_TIMEOUT=${DEMO_EVENT_TIMEOUT:-10}
PROD_PLACES_URL=${DEMO_PROD_PLACES_URL:-https://places.16-170-80-134.sslip.io}
PROD_GRAFANA_URL=${DEMO_PROD_GRAFANA_URL:-https://observability.16-170-80-134.sslip.io}
PROD_SSH=${DEMO_PROD_SSH:-ec2-user@places.16-170-80-134.sslip.io}
PROD_DIR=${DEMO_PROD_DIR:-'~/feup.devops.places'}
ROOT=$(cd "$(dirname "$0")/.." && pwd)

# The one table of steps, in the rubric's demo order (docs/project-grading-rubric.md, "Final demo").
# safe=yes: the step changes nothing it can't undo, so `rehearse` runs it.
# Steps still marked "pending" are added by later tickets of #57; they stay safe=no until written.
# `health` is the framework's own check that the local stack answers; it demonstrates no rubric item.
#  step           stack       item      safe  what it runs
STEPS='
scenario        prod        G1,G2,I6  yes   end-to-end scenario through the AWS Gateway with production tokens
health          local       -         yes   GET internal /health/live answers 200 {"status":"ok"}
ops             local       I1,A2     no    submitVenue, getVenue, requestBooking, checkAvailability
compose         local       I5        no    on a fresh clone: docker compose down, up; a Venue made before is kept
openapi         local       I2        yes   searchVenues and getVenue of no Venue; each answered status is in openapi.yaml
security        local       I3        no    POST /venues: no token 401, wrong role 403, venue-manager 201
event           local       I6,A4     no    supplementary to scenario: play G2, publish EventCancelled; the Places consumer removes the Booking
r1              prod        R1        no    cut Places off Amazon MQ with an iptables rule: a Booking answers 201, waits in the outbox, flushes once the rule goes
r2              prod        R2        no    over ssh, kill, then stop, places-1 under load: every request answers 200
traffic         prod        O1        no    send 2xx, 401, 403 and 404 requests to the public host for the Grafana panels
o2              prod        O2        no    send a request with an X-Correlation-Id, print its Request trace link
ci              local       I7,I4,I8  yes   green CI run of the latest main commit, verified failed-gate run, gitleaks over all history, issues, merged PRs, scripts/pm-evidence.sh
diagram         local       A1        no    Figure 3: Nginx, both Places replicas and PostgreSQL (peers in integrated)
data            local       A3        no    the call refreshRatings makes to G1, GET /api/v1/ratings/venues, then that Rating in Places
communication   local       A4        no    POST /bookings as G2 answers 201, then BookingConfirmed arrives on exchange places
tokens          local       A5        no    G4 POST /users/login as Venue Manager and Promoter, the roles each token carries
integrated      integrated  G3,A1     no    Figure 3 peers, broker and Gateway: compare G4 config --services with ps -a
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

# parse_response OUTPUT: sets STATUS and BODY from curl output whose last line is -w '\n%{http_code}'.
parse_response() {
  STATUS=${1##*$'\n'}
  BODY=${1%$'\n'*}
}

# call METHOD URL [CURL_ARGS...]: sets STATUS and BODY from the response; fails when nothing answers.
call() {
  local method=$1 url=$2 out
  shift 2
  out=$(curl -s --max-time 10 -X "$method" -w '\n%{http_code}' "$@" "$url") || die "$method $url: no response"
  parse_response "$out"
}

# expect METHOD URL STATUS BODY [CURL_ARGS...]: fails loudly unless the response has STATUS and its body contains BODY.
# Tokens go on curl's command line: fine on the presenter's own machine.
expect() {
  local method=$1 url=$2 status=$3 body=$4
  shift 4
  call "$method" "$url" "$@"
  echo "  $method $url -> $STATUS"
  if [ "$STATUS" != "$status" ] || [[ "$BODY" != *"$body"* ]]; then
    {
      echo "FAIL $method $url"
      echo "  expected: $status $body"
      echo "  actual:   $STATUS $BODY"
    } >&2
    exit 1
  fi
}

# json EXPR: prints the JavaScript EXPR evaluated on the JSON read from BODY, which it names `d`.
json() {
  printf '%s' "$BODY" | node -e '
    let s = "";
    process.stdin.on("data", (c) => (s += c)).on("end", () => {
      const v = new Function("d", "return " + process.argv[1])(JSON.parse(s));
      console.log(typeof v === "string" ? v : JSON.stringify(v));
    });' "$1"
}

uuid() { node -e 'console.log(crypto.randomUUID())'; }

# show_services COMPOSE_ARGS...: shows `docker compose ps` and sets STATES to "service state exit-code" lines.
show_services() {
  STATES=$(docker compose "$@" ps -a --format '{{.Service}} {{.State}} {{.ExitCode}}') || die "docker compose $* ps: failed"
  docker compose "$@" ps -a
}

# Compare every configured service with ps -a, including completed setup jobs.
check_services() {
  local jobs=$1 services bad label service missing="" figure
  figure=$(cat)
  shift
  services=$(docker compose "$@" config --services) || die "docker compose $* config --services failed"
  [[ "$services" =~ [^[:space:]] ]] || die "docker compose $* config lists no services"
  show_services "$@"
  bad=$(printf '%s\n' "$STATES" | awk -v want="$(printf '%s' "$services" | tr '\n' ' ')" -v jobs=" $jobs " '
    NF {
      seen[$1] = 1
      if ($2 == "running") next
      if ($2 == "exited" && $3 == "0" && index(jobs, " " $1 " ")) next
      failure[$1] = $2 ($2 == "exited" ? " " $3 : "")
    }
    END {
      n = split(want, w, /[[:space:]]+/)
      for (i = 1; i <= n; i++) {
        s = w[i]
        if (s == "") continue
        if (!(s in seen)) print s " (not started)"
        else if (s in failure) print s " (" failure[s] ")"
      }
    }')
  [ -z "$bad" ] || die "not running: $(printf '%s\n' "$bad" | paste -sd, -)"

  # The active configuration can itself omit a Figure 3 service. Read the
  # figure labels from the caller and show only rows verified by the check.
  echo "Figure 3"
  while read -r service label; do
    if ! grep -Fxq "$service" <<< "$services"; then
      missing="$missing $service"
    else
      printf '  %-24s %s running\n' "$label" "$service"
    fi
  done <<< "$figure"
  [ -z "$missing" ] || die "Figure 3 missing from Compose config:$missing"
}

step_health() { expect GET "$LOCAL_INTERNAL_URL/health/live" 200 '{"status":"ok"}'; }

compose() { docker compose -f "$ROOT/docker-compose.yml" "$@"; }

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

# Keep ordinary runs and CI non-interactive. On EOF finish the recovery or cleanup.
present_pause() {
  if [ "${PLACES_PRESENTING:-}" = 1 ] && [ -t 0 ]; then
    printf '\n# %s [Enter] ' "$1"
    IFS= read -r _ || true
  fi
}

# --- R1 on production (ADR-0014 decision 7): an iptables rule cuts only Places off Amazon MQ.

# The remote half of r1 and r2, run by bash on the production host in the deploy checkout: block, unblock,
# call METHOD PATH [BODY [CORRELATION_ID]] against the internal listener through Nginx,
# replica NAME METHOD PATH against one replica's internal listener, sql STATEMENT, or compose ARGS...
# The rule sits in DOCKER-USER, which sees only container traffic, and matches only the addresses of
# places-1 and places-2 towards the broker's port 5671, so the host and any other container keep the broker.
IFS= read -r -d '' PROD_REMOTE <<'REMOTE' || true
set -euo pipefail
cd "${1/#\~/$HOME}"
shift
export COMPOSE_FILE=docker-compose.yml:docker-compose.prod.yml
tag=places-demo-r1
ips() { docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$@" | xargs | tr ' ' ,; }
tagged() { sudo -n iptables -S DOCKER-USER | { grep -e "--comment $tag" || true; }; }
case $1 in
  block)
    broker_host=$(sed -n "s|^PROD_RABBITMQ_URL=[\"']*amqps://.*@\([^:/@\"']*\).*|\1|p" .env)
    [ -n "$broker_host" ] || { echo "no amqps PROD_RABBITMQ_URL in $PWD/.env" >&2; exit 1; }
    broker=$(getent ahostsv4 "$broker_host" | awk '{ print $1 }' | sort -u | paste -sd , -)
    [ -n "$broker" ] || { echo "cannot resolve $broker_host" >&2; exit 1; }
    places=$(ips places-1 places-2)
    sudo -n iptables -I DOCKER-USER -s "$places" -d "$broker" -p tcp --dport 5671 -m comment --comment "$tag" -j DROP
    tagged ;;
  unblock)
    # Deletes every tagged rule, so a retry, or a replica that changed address, leaves none behind.
    # The rule's words hold no spaces, so word splitting rebuilds its arguments.
    tagged | sed 's/^-A /-D /' | while read -r rule; do sudo -n iptables $rule; done
    [ -z "$(tagged)" ] ;;
  call|replica)
    # Nginx round-robins the replicas, so a check that must hold on each one asks it directly on :3001.
    if [ "$1" = call ]; then target=$(docker compose ps -q nginx):8081; else target=$2:3001; shift; fi
    addr=$(ips "${target%:*}" | cut -d , -f 1)
    curl -s --max-time 10 -X "$2" -w '\n%{http_code}' -H 'X-Service-Name: events' -H 'Content-Type: application/json' \
      ${4:+-d "$4"} ${5:+-H "X-Correlation-Id: $5"} "http://$addr:${target##*:}$3" ;;
  compose) shift; docker compose "$@" ;;
  sql) docker compose exec -T postgres sh -c 'psql -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<<"$2" ;;
  *) echo "unknown action $1" >&2; exit 2 ;;
esac
REMOTE

# prod_ssh COMMAND: runs one shell command on the production host. -n keeps it off this script's stdin.
prod_ssh() { ssh -n -o BatchMode=yes -o ConnectTimeout=10 "$PROD_SSH" "$1"; }

# on_prod ACTION [ARGS...]: runs PROD_REMOTE on the production host. Every word is quoted for the remote shell.
on_prod() {
  prod_ssh "bash -c $(printf %q "$PROD_REMOTE") r1 $(printf '%q ' "$PROD_DIR" "$@")" || return 1
}

# prod_call METHOD PATH [BODY [CORRELATION_ID]]: sets STATUS and BODY from Places' internal listener on the production host.
prod_call() {
  local out
  out=$(on_prod call "$@") || die "$1 $2 on $PROD_SSH: no response"
  parse_response "$out"
}
# prod_expect METHOD PATH STATUS [BODY [CORRELATION_ID]]: fails loudly unless the response has STATUS.
prod_expect() {
  prod_call "$1" "$2" "${4:-}" "${5:-}"
  echo "  $1 $2 -> $STATUS (internal listener on $PROD_SSH)"
  [ "$STATUS" = "$3" ] || { echo "FAIL $1 $2"; echo "  expected: $3"; echo "  actual:   $STATUS $BODY"; } >&2
  [ "$STATUS" = "$3" ] || exit 1
}
# The checks below take the replica last, so every_replica can append each name in turn.
# replica_get PATH REPLICA: sets STATUS and BODY from one replica's internal listener.
replica_get() {
  local out
  out=$(on_prod replica "$2" GET "$1") || die "GET $1 on $2 ($PROD_SSH): no response"
  parse_response "$out"
}
prod_metric() { replica_get /metrics "$2"; printf '%s\n' "$BODY" | awk -v m="$1" '$1 == m { print $2 }'; }
prod_metric_is() { [ "$(prod_metric "$1" "$3")" = "$2" ]; }
prod_metric_positive() { [ "$(prod_metric "$1" "$2")" -gt 0 ] 2>/dev/null; }
prod_rabbitmq_is() { replica_get /health/ready "$2"; [ "$STATUS" = 200 ] && [[ "$BODY" == *"\"rabbitmq\":\"$1\""* ]]; }
# every_replica CHECK ARGS...: succeeds when CHECK ARGS... REPLICA holds for places-1 and places-2.
every_replica() { local replica; for replica in places-1 places-2; do "$@" "$replica" || return 1; done; }

remove_broker_rule() {
  echo "  removing the DOCKER-USER rule on $PROD_SSH"
  on_prod unblock || { echo "demo.sh: could not remove the rule; run: ssh $PROD_SSH sudo iptables -S DOCKER-USER" >&2; return 1; }
}

# What r1 still has to undo; each is cleared once done.
R1_RULE_ADDED='' R1_BOOKING='' R1_VENUE=''
# Undoes r1 on any exit: remove the rule, cancel the Booking so peers that saw BookingConfirmed also get
# BookingCancelled, give the outbox up to 60 s to publish it, then drop the demo Venue.
r1_cleanup() {
  local unblocked=no i
  if [ -n "$R1_RULE_ADDED" ]; then remove_broker_rule && unblocked=yes; else unblocked=yes; fi
  if [ -n "$R1_BOOKING" ]; then
    echo "  cancelling Booking $R1_BOOKING"
    [ "$(on_prod call DELETE "/bookings/$R1_BOOKING" | tail -n 1)" = 204 ] ||
      echo "demo.sh: could not cancel Booking $R1_BOOKING; peers keep its BookingConfirmed" >&2
    # Without the rule removed the cancel cannot leave the outbox, so do not wait for it.
    if [ $unblocked = yes ]; then
      for ((i = 0; i < 60; i++)); do
        (every_replica prod_metric_is places_outbox_pending 0) 2>/dev/null && break
        sleep 1
      done
    fi
  fi
  [ -z "$R1_VENUE" ] || on_prod sql "DELETE FROM venue WHERE id = '$R1_VENUE';" >/dev/null ||
    echo "demo.sh: could not delete demo Venue $R1_VENUE" >&2
}

step_r1() {
  local venue cid booking
  cid=demo-outage-$(date +%s)
  venue=$(uuid)
  R1_VENUE=$venue
  on_prod sql "INSERT INTO venue (id, venue_manager_id, name, street, postal_code, city, latitude, longitude,
                   capacity, area, price_per_day, type, images, equipment, rooms)
VALUES ('$venue', '$(uuid)', 'Demo outage venue', 'Rua do Demo 1', '4000-001', 'Porto', 41.15, -8.61,
        100, 250, 500.00, 'auditorium', '[]', '[]', '[]');" >/dev/null || die "could not insert a demo Venue on $PROD_SSH"
  # The rule must go whatever ends the step: a failed check, Ctrl-C, or a terminal closing.
  trap r1_cleanup EXIT
  trap 'exit 130' INT TERM HUP
  echo "  sudo iptables -I DOCKER-USER ... --dport 5671 -j DROP (on $PROD_SSH)"
  R1_RULE_ADDED=1
  on_prod block | sed 's/^/  /' || die "could not add the DOCKER-USER rule on $PROD_SSH"
  # amqplib notices a silent broker after missing two heartbeats; Amazon MQ proposes 60 s.
  # Each replica misses its own heartbeats, so one can notice up to a heartbeat after the other.
  until_true 180 '/health/ready of every replica to report RabbitMQ degraded' every_replica prod_rabbitmq_is degraded
  echo '  /health/ready of places-1 and places-2 answers 200 with "rabbitmq":"degraded"'
  prod_expect POST /bookings 201 \
    "{\"eventId\":\"$(uuid)\",\"promoterId\":\"$(uuid)\",\"venueId\":\"$venue\",\"firstDay\":\"2031-03-01\",\"lastDay\":\"2031-03-02\"}" "$cid"
  echo "  POST /bookings with X-Correlation-Id: $cid answered 201"
  booking=$(json 'd.id ?? ""')
  R1_BOOKING=$booking
  # Every replica counts the same outbox table, so each reports the held message.
  until_true 15 'places_outbox_pending above 0 on every replica' every_replica prod_metric_positive places_outbox_pending
  every_replica prod_metric_is places_rabbitmq_connected 0 || die 'places_rabbitmq_connected is not 0 while the broker is cut off'
  echo "  places-1 and places-2: places_outbox_pending $(prod_metric places_outbox_pending places-1), places_rabbitmq_connected 0"
  echo "  Grafana: $PROD_GRAFANA_URL/d/places-overview"
  present_pause 'The booking committed and waits in the outbox. Remove the rule and watch it drain.'
  remove_broker_rule || exit 1
  R1_RULE_ADDED=''
  until_true 120 'the outbox to flush' every_replica prod_metric_is places_outbox_pending 0
  until_true 60 '/health/ready of every replica to report RabbitMQ up' every_replica prod_rabbitmq_is up
  until_true 30 'places_rabbitmq_connected to be 1 on every replica' every_replica prod_metric_is places_rabbitmq_connected 1
  echo "  places-1 and places-2: places_outbox_pending 0, places_rabbitmq_connected 1"
  # Cancel, so peers that charged the Booking close it, then drop the demo Venue (its Bookings cascade).
  prod_expect DELETE "/bookings/$booking" 204
  R1_BOOKING=''
  until_true 60 'BookingCancelled to leave the outbox' every_replica prod_metric_is places_outbox_pending 0
  on_prod sql "DELETE FROM venue WHERE id = '$venue';" >/dev/null || die "could not delete demo Venue $venue"
  R1_VENUE=''
  trap - EXIT INT TERM HUP
}

# --- Production resilience and observability (R2, O1, O2), ADR-0014 decision 7: traffic goes to Places' own
# public host, failures are caused over ssh on the EC2 host, and the effects show on production Grafana.
# Every printed Grafana link points at the gated host and carries no credentials.

# Fails unless Places' own public host answers; the prod stack check covers only G4's Gateway.
require_places_host() {
  curl -s -o /dev/null --max-time 5 "$PROD_PLACES_URL/" || die "stack 'prod' is not up: nothing answers at $PROD_PLACES_URL"
}

# prod_compose ARGS...: runs docker compose in the production checkout on the EC2 host, over ssh.
prod_compose() { on_prod compose "$@"; }

# Fails, before r2 stops anything, unless the EC2 host answers over ssh and runs both replicas.
require_prod_replicas() {
  local running service
  running=$(prod_compose ps --status running --services) || die "cannot reach the production host over ssh ($PROD_SSH)"
  for service in places-1 places-2; do
    grep -qx "$service" <<<"$running" || die "production service '$service' is not running"
  done
}

# "state exit-code health" of places-1 on the EC2 host, e.g. "exited 137" or "running 0 healthy".
replica_state() { prod_compose ps -a --format '{{.State}} {{.ExitCode}} {{.Health}}' places-1; }
state_is() { [ "$(replica_state | awk '{ print $1, $2 }')" = "$1" ]; }
healthy() { [ "$(replica_state | awk '{ print $3 }')" = healthy ]; }

# load N: sends N requests to GET /venues on the public host, 0.1 s apart, and prints a count per status.
load() {
  local i
  for ((i = 0; i < $1; i++)); do
    curl -s -o /dev/null --max-time 5 -w '%{http_code}\n' -H "authorization: Bearer $DEMO_VENUE_MANAGER_TOKEN" \
      "$PROD_PLACES_URL/venues" || true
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
  prod_compose start places-1 >/dev/null 2>&1 || die 'could not start places-1'
  until_true 90 'places-1 to be healthy again' healthy
}

step_r2() {
  require_places_host
  token DEMO_VENUE_MANAGER_TOKEN >/dev/null
  require_prod_replicas
  trap 'prod_compose start places-1 >/dev/null 2>&1' EXIT
  local since
  echo "  on $PROD_SSH: docker compose kill places-1"
  under_load prod_compose kill places-1
  state_is 'exited 137' || die 'places-1 did not exit 137 after docker kill'
  echo '  places-1 exited 137 and places-2 answered every request'
  restart_places_1
  since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  echo "  on $PROD_SSH: docker compose stop places-1"
  under_load prod_compose stop places-1
  state_is 'exited 0' || die 'places-1 did not exit 0 after docker stop'
  prod_compose logs --no-log-prefix --since "$since" places-1 2>/dev/null |
    grep -F 'Received shutdown signal; draining Places' >/dev/null || die 'places-1 logged no graceful shutdown'
  echo '  places-1 drained and exited 0'
  restart_places_1
  trap - EXIT
  echo '  places-1 is healthy again'
  echo "  Grafana: $PROD_GRAFANA_URL/d/places-overview"
}

step_traffic() {
  require_places_host
  local vm wrong i
  vm=$(token DEMO_VENUE_MANAGER_TOKEN)
  wrong=$(token DEMO_WRONG_ROLE_TOKEN)
  for ((i = 0; i < 30; i++)); do expect GET "$PROD_PLACES_URL/venues" 200 '' -H "authorization: Bearer $vm"; done
  for ((i = 0; i < 10; i++)); do
    expect GET "$PROD_PLACES_URL/venues" 401 ''
    expect POST "$PROD_PLACES_URL/venues" 403 '' -H "authorization: Bearer $wrong" -H 'content-type: application/json' --data "$VENUE"
    expect GET "$PROD_PLACES_URL/venues/$(uuid)" 404 '' -H "authorization: Bearer $vm"
  done
  echo '  sent 30 x 200 (GET /venues), 10 x 401 (no token), 10 x 403 (POST /venues, wrong role), 10 x 404 (no such Venue)'
  echo "  Grafana: $PROD_GRAFANA_URL/d/places-overview, panels O1 · Request Rate (req/s), O1 · Error Rate (4xx / 5xx), O1 · p95 Latency"
}

# header NAME: prints the value of response header NAME from HEADERS (curl -D output).
header() { printf '%s\n' "$HEADERS" | tr -d '\r' | awk -v n="$1" 'tolower($1) == tolower(n) ":" { print $2 }'; }

step_o2() {
  require_places_host
  local vm cid status trace_id link
  vm=$(token DEMO_VENUE_MANAGER_TOKEN)
  cid=demo-$(date +%s)
  HEADERS=$(curl -s -o /dev/null -D - --max-time 10 -H "authorization: Bearer $vm" -H "X-Correlation-Id: $cid" \
    "$PROD_PLACES_URL/venues") || die "GET $PROD_PLACES_URL/venues: no response"
  status=$(printf '%s\n' "$HEADERS" | awk 'NR == 1 { print $2 }')
  [ "$status" = 200 ] || die "GET $PROD_PLACES_URL/venues with X-Correlation-Id: $cid answered $status"
  [ "$(header X-Correlation-Id)" = "$cid" ] || die "Places did not answer X-Correlation-Id: $cid back"
  # traceresponse (W3C Trace Context Level 2): 00-<trace id>-<span id>-<flags>.
  trace_id=$(header traceresponse | cut -d- -f2)
  echo "  GET /venues with X-Correlation-Id: $cid answered 200${trace_id:+, trace $trace_id}"
  link="$PROD_GRAFANA_URL/d/places-request-trace?var-correlation_id=$cid"
  if [ -n "$trace_id" ]; then
    link="$link&var-trace_id=$trace_id"
  else
    echo '  Places sent no traceresponse header: pick the trace in the dashboard'
  fi
  echo "  Grafana (O2 Request trace, behind the observability login): $link"
}

step_diagram() {
  check_services rabbitmq-init -f "$ROOT/docker-compose.yml" <<'FIGURE'
nginx Nginx
places-1 Places replica 1
places-2 Places replica 2
postgres PostgreSQL
FIGURE
}

step_data() {
  local reviews pairs pair id average rating
  # The URL the running Places fetches from, so the step shows the call that brought the Rating.
  reviews=${DEMO_REVIEWS_URL:-$(docker exec places-1 printenv REVIEWS_URL 2>/dev/null || true)}
  [ -n "$reviews" ] ||
    die "places-1 runs without REVIEWS_URL: set it in .env (G1: https://reviews-service-fhmv.onrender.com) and restart"
  echo "refreshRatings calls GET $reviews/api/v1/ratings/venues"
  call GET "$reviews/api/v1/ratings/venues"
  [ "$STATUS" = 200 ] || die "G1 answered $STATUS $BODY"
  echo "  -> $STATUS $BODY"
  pairs=$(json 'd.map((r) => r.venueId + "=" + r.average).join(" ")') || die "G1 answered no list of Ratings: $BODY"
  for pair in $pairs; do
    id=${pair%%=*}
    average=${pair#*=}
    call GET "$LOCAL_INTERNAL_URL/venues/$id" -H 'X-Service-Name: events'
    [ "$STATUS" = 200 ] || continue
    echo "GET /venues/$id -> $STATUS $BODY"
    rating=$(json 'd.rating')
    [ "$rating" = "$average" ] ||
      die "Venue $id: Places has Rating $rating, G1 has $average; wait for the next refreshRatings run, or restart places-1 and places-2"
    return
  done
  die "no Venue rated at G1 exists on this stack: submit one, review it at G1, then wait for refreshRatings"
}

KEYCHAIN_SERVICE=feup.devops.places.demo

setup_accounts() {
  [ -x /usr/bin/security ] || die 'setup requires macOS Keychain'
  local role email
  for role in venue-manager promoter; do
    read -r -p "$role email: " email
    [ -n "$email" ] || die 'email required'
    # With -w last, security prompts privately for the password.
    /usr/bin/security add-generic-password -U -a "$email" -s "$KEYCHAIN_SERVICE" -w
    git -C "$ROOT" config --local "places-demo.$role" "$email"
  done
}

# login ROLE EMAIL_VAR PASSWORD_VAR [BASE_URL]: logs in at G4, sets LOGIN_TOKEN, and fails unless the token carries ROLE.
login() {
  local role=$1 email_var=$2 password_var=$3 base_url=${4:-$USERS_URL} roles
  # Never send Keychain credentials to an overridden Gateway or mix partial overrides.
  if [ "$base_url" = "$GATEWAY" ] && [ -x /usr/bin/security ] &&
     [ -z "${!email_var:-}" ] && [ -z "${!password_var:-}" ]; then
    local saved_email
    saved_email=$(git -C "$ROOT" config --local --get "places-demo.$role" || true)
    if [ -n "$saved_email" ]; then
      printf -v "$email_var" '%s' "$saved_email"
      local saved_password
      saved_password=$(/usr/bin/security find-generic-password -s "$KEYCHAIN_SERVICE" -a "$saved_email" -w) ||
        die "cannot read $role from Keychain (run ./scripts/demo.sh setup)"
      printf -v "$password_var" '%s' "$saved_password"
    fi
  fi
  [ -n "${!email_var:-}" ] && [ -n "${!password_var:-}" ] || die "set $email_var and $password_var (the demo's $role account)"
  # The body goes through stdin, so the password never shows in the process list.
  local body
  body=$(EMAIL=${!email_var} PASSWORD=${!password_var} node -e \
    'console.log(JSON.stringify({ email: process.env.EMAIL, password: process.env.PASSWORD }))') ||
    die "could not build the login body"
  call POST "$base_url/users/login" -H 'content-type: application/json' --data-binary @- <<<"$body"
  [ "$STATUS" = 200 ] || die "login as ${!email_var}: $STATUS $BODY"
  LOGIN_TOKEN=$(json 'd.access_token ?? ""')
  [ -n "$LOGIN_TOKEN" ] || die "login as ${!email_var}: answered no access_token"
  roles=$(json '[].concat(JSON.parse(Buffer.from(d.access_token.split(".")[1], "base64url")).roles ?? []).join(",")')
  echo "${!email_var}: token carries roles=$roles"
  [[ ",$roles," == *",$role,"* ]] || die "${!email_var}'s token lacks the $role role"
}

step_tokens() {
  login venue-manager DEMO_VENUE_MANAGER_EMAIL DEMO_VENUE_MANAGER_PASSWORD
  login promoter DEMO_PROMOTER_EMAIL DEMO_PROMOTER_PASSWORD
}

# A valid 9-digit Portuguese NIF (modulo-11 check digit), fresh per call, for G2's POST /promoters.
nif() {
  local d s=0 i c
  d="2$(printf '%07d' $(((RANDOM * 32768 + RANDOM) % 10000000)))"
  for ((i = 0; i < 8; i++)); do s=$((s + ${d:i:1} * (9 - i))); done
  c=$((11 - s % 11))
  [ "$c" -ge 10 ] && c=0
  echo "$d$c"
}

# billing_charge_is BASE_URL PROMOTER_TOKEN EVENT_ID BOOKING_ID WANT_STATUS
billing_charge_is() {
  call GET "$1/venue-charges?eventId=$3" -H "authorization: Bearer $2"
  [ "$STATUS" = 200 ] || return 1
  local found
  found=$(BOOKING=$4 WANT=$5 json '(d.items ?? []).some((c) => c.bookingId === process.env.BOOKING && c.status === process.env.WANT)') || return 1
  [ "$found" = true ]
}

# event_status_is BASE_URL PROMOTER_TOKEN EVENT_ID WANT_STATUS
event_status_is() {
  call GET "$1/events/$3" -H "authorization: Bearer $2"
  [ "$STATUS" = 200 ] || return 1
  [ "$(json 'd.status ?? ""')" = "$4" ]
}

# G1 & G2: end-to-end scenario through G4's AWS Gateway with production tokens from G4's Users service.
step_scenario() {
  local vm_token promoter_token venue_id promoter_body day event_id booking_id
  local pairs pair rated_id average rating matched=0

  # 1. Log in as Venue Manager and Promoter through G4's AWS Gateway.
  login venue-manager DEMO_VENUE_MANAGER_EMAIL DEMO_VENUE_MANAGER_PASSWORD "$PROD_URL"
  vm_token=$LOGIN_TOKEN
  login promoter DEMO_PROMOTER_EMAIL DEMO_PROMOTER_PASSWORD "$PROD_URL"
  promoter_token=$LOGIN_TOKEN

  # 2. Venue Manager submits a fresh Venue through G4's AWS Gateway (proves G2).
  expect POST "$PROD_URL/venues" 201 '"venueManagerId"' \
    -H "authorization: Bearer $vm_token" -H 'content-type: application/json' --data "$VENUE"
  venue_id=$(json 'd.id ?? ""')
  [ -n "$venue_id" ] || die "submitVenue answered no id"

  # 3. Promoter ensures their G2 Promoter profile exists and creates a fresh Event at G2.
  promoter_body=$(TAX_ID=$(nif) EMAIL=$DEMO_PROMOTER_EMAIL node -e \
    'console.log(JSON.stringify({ taxId: process.env.TAX_ID, contactEmail: process.env.EMAIL }))') ||
    die "could not build the promoter body"
  call POST "$PROD_URL/promoters" -H "authorization: Bearer $promoter_token" \
    -H 'content-type: application/json' --data-binary @- <<<"$promoter_body"
  echo "  POST $PROD_URL/promoters -> $STATUS"
  if [ "$STATUS" != 201 ] && { [ "$STATUS" != 409 ] || [[ "$BODY" != *already-promoter* ]]; }; then
    die "registerPromoter answered $STATUS $BODY"
  fi

  day=$((2030 + RANDOM % 10))-$(printf %02d $((1 + RANDOM % 12)))-$(printf %02d $((1 + RANDOM % 28)))
  expect POST "$PROD_URL/events" 201 '"eventId"' \
    -H "authorization: Bearer $promoter_token" -H 'content-type: application/json' \
    --data "{\"title\":\"Demo Concert\",\"description\":\"Places end-to-end scenario\",\"category\":\"MUSIC\",\"maxTickets\":100,\"startDateTime\":\"${day}T20:00:00Z\",\"endDateTime\":\"${day}T23:00:00Z\"}"
  event_id=$(json 'd.eventId ?? ""')
  [ -n "$event_id" ] || die "createEvent answered no eventId"

  # 4. Promoter books the Venue via G2 (which calls Places POST /bookings on the internal host) and publishes the Event.
  expect PUT "$PROD_URL/events/$event_id/place" 200 '"reservationId"' \
    -H "authorization: Bearer $promoter_token" -H 'content-type: application/json' \
    --data "{\"placeId\":\"$venue_id\"}"
  booking_id=$(json 'd.reservationId ?? ""')
  [ -n "$booking_id" ] || die "bookPlace answered no reservationId"
  # One line naming all three ids, so each peer reaction below can be traced to the same Booking (I6).
  echo "  Booking $booking_id of Event $event_id on Venue $venue_id"
  expect POST "$PROD_URL/events/$event_id/publish" 204 '' -H "authorization: Bearer $promoter_token"

  # 5. Places publishes BookingConfirmed on exchange places; G3 Billing creates a PENDING venue charge.
  until_true "$EVENT_TIMEOUT" "G3 Billing to create a PENDING venue charge for Booking $booking_id" \
    billing_charge_is "$PROD_URL" "$promoter_token" "$event_id" "$booking_id" PENDING
  echo "  G3 Billing created PENDING venue charge for Booking $booking_id"

  present_pause 'The concert is published and the charge is pending. Cancel the booking now.'

  # 6. Venue Manager cancels the Booking through G4's AWS Gateway.
  expect DELETE "$PROD_URL/venues/$venue_id/bookings/$booking_id" 204 '' -H "authorization: Bearer $vm_token"

  # 7. Places publishes BookingCancelled; G2 cancels the Event and G3 Billing cancels the venue charge.
  until_true "$EVENT_TIMEOUT" "G2 Event $event_id to become CANCELLED" \
    event_status_is "$PROD_URL" "$promoter_token" "$event_id" CANCELLED
  echo "  G2 Event $event_id is CANCELLED"
  until_true "$EVENT_TIMEOUT" "G3 Billing venue charge for Booking $booking_id to become CANCELLED" \
    billing_charge_is "$PROD_URL" "$promoter_token" "$event_id" "$booking_id" CANCELLED
  echo "  G3 Billing venue charge for Booking $booking_id is CANCELLED"

  # 8. G2 publishes EventCancelled on exchange events; Places handles it idempotently (no Booking remains).
  expect GET "$PROD_URL/venues/$venue_id/bookings" 200 '[]' -H "authorization: Bearer $vm_token"
  [ "$BODY" = '[]' ] || die "expected no Bookings remaining for Venue $venue_id, got: $BODY"
  echo "  Remaining bookings for Venue $venue_id: $BODY"

  # 9. GET /venues/{venueId} through G4's AWS Gateway, and verify cached Rating from G1 when rated Venues exist.
  expect GET "$PROD_URL/venues/$venue_id" 200 "\"id\":\"$venue_id\"" -H "authorization: Bearer $vm_token"
  call GET "$PROD_URL/ratings/venues"
  [ "$STATUS" = 200 ] || die "G1 GET /ratings/venues answered $STATUS $BODY"
  pairs=$(json 'd.map((r) => r.venueId + "=" + r.average).join(" ")') || die "G1 answered no list of Ratings: $BODY"
  for pair in $pairs; do
    rated_id=${pair%%=*}
    average=${pair#*=}
    if [ -n "${DEMO_RATED_VENUE_ID:-}" ] && [ "$rated_id" != "$DEMO_RATED_VENUE_ID" ]; then continue; fi
    call GET "$PROD_URL/venues/$rated_id" -H "authorization: Bearer $vm_token"
    [ "$STATUS" = 200 ] || continue
    echo "  GET $PROD_URL/venues/$rated_id -> $STATUS (cached G1 Rating)"
    rating=$(json 'd.rating')
    [ "$rating" = "$average" ] ||
      die "Venue $rated_id: Places has Rating $rating, G1 has $average; wait for the next refreshRatings run"
    matched=1
    break
  done
  if [ "$matched" -eq 0 ]; then
    if [ -n "${DEMO_RATED_VENUE_ID:-}" ]; then
      die "DEMO_RATED_VENUE_ID=$DEMO_RATED_VENUE_ID was not found with a Rating in both G1 and Places"
    fi
    echo "  G1 /ratings/venues returned no rated Venue present in Places yet"
  fi

  # Cleanup: remove the fresh demo Venue so `scenario` stays safe to repeat.
  expect DELETE "$PROD_URL/venues/$venue_id" 204 '' -H "authorization: Bearer $vm_token"
}

# rabbit_auth: curl's config for the broker login, read from stdin so the password stays out of argv.
rabbit_auth() { printf 'user = "%s:%s"\n' "$RABBITMQ_USER" "$RABBITMQ_PASSWORD"; }

# rabbit METHOD PATH [BODY]: calls the local broker's management API.
rabbit() {
  call "$1" "$RABBITMQ_URL/api/$2" -K - -H 'content-type: application/json' ${3:+-d "$3"} <<<"$(rabbit_auth)"
  [[ $STATUS == 2?? ]] || die "RabbitMQ $1 /api/$2: $STATUS $BODY"
}

step_communication() {
  local queue=$DEMO_QUEUE venue booking day i
  # A queue of the demo's own, bound as G3 Billing's is, so the demo takes no event from a real consumer.
  rabbit PUT "queues/%2F/$queue" '{"durable":false,"auto_delete":false}'
  trap 'rabbit_auth | curl -s -o /dev/null -K - -X DELETE "$RABBITMQ_URL/api/queues/%2F/$DEMO_QUEUE"' EXIT
  rabbit POST "bindings/%2F/e/places/q/$queue" '{"routing_key":"BookingConfirmed"}'

  call GET "$LOCAL_INTERNAL_URL/venues" -H 'X-Service-Name: events'
  venue=$(json 'd[0]?.id ?? ""')
  [ -n "$venue" ] || die "no listed Venue on this stack: submit one first"
  # A random day far ahead, so a rehearsal's Booking does not clash with the last one.
  day=$((2090 + RANDOM % 10))-$(printf %02d $((1 + RANDOM % 12)))-$(printf %02d $((1 + RANDOM % 28)))

  echo "Synchronous: G2 calls POST /bookings on the internal listener (X-Service-Name: events)"
  call POST "$LOCAL_INTERNAL_URL/bookings" -H 'X-Service-Name: events' -H 'content-type: application/json' \
    -d "{\"eventId\":\"$(uuid)\",\"promoterId\":\"$(uuid)\",\"venueId\":\"$venue\",\"firstDay\":\"$day\",\"lastDay\":\"$day\"}"
  echo "  -> $STATUS $BODY"
  [ "$STATUS" = 201 ] || die "POST /bookings: expected 201, got $STATUS $BODY"
  booking=$(json 'd.id')

  echo "Asynchronous: the outbox publishes BookingConfirmed on exchange places"
  for ((i = 0; i < EVENT_TIMEOUT; i++)); do
    rabbit POST "queues/%2F/$queue/get" '{"count":10,"ackmode":"ack_requeue_false","encoding":"auto"}'
    if [[ $BODY == *"$booking"* ]]; then
      echo "  -> places/BookingConfirmed $(BOOKING=$booking json 'd.find((m) => m.payload.includes(process.env.BOOKING)).payload')"
      return
    fi
    sleep 1
  done
  die "no BookingConfirmed event for Booking $booking within ${EVENT_TIMEOUT}s"
}

# Fetch fresh tokens once per local step. Explicit tokens still take priority.
prepare_local_tokens() {
  local required=DEMO_VENUE_MANAGER_TOKEN var
  case $1 in security|traffic) required="$required DEMO_WRONG_ROLE_TOKEN" ;; esac
  for var in $required; do
    if [ -n "${!var:-}" ]; then continue; fi
    if [ "$LOCAL_PUBLIC_URL" != http://localhost:8080 ] && [ "$USERS_URL" = "$GATEWAY" ]; then
      die "set $var for a custom local endpoint"
    fi
    case $var in
      DEMO_VENUE_MANAGER_TOKEN) login venue-manager DEMO_VENUE_MANAGER_EMAIL DEMO_VENUE_MANAGER_PASSWORD ;;
      DEMO_WRONG_ROLE_TOKEN) login promoter DEMO_PROMOTER_EMAIL DEMO_PROMOTER_PASSWORD ;;
    esac
    printf -v "$var" '%s' "$LOGIN_TOKEN"
  done
}

# Prints the value of a token variable, or fails naming it.
token() {
  local value=${!1:-}
  [ -n "$value" ] || die "set $1 (see the header of scripts/demo.sh)"
  printf '%s' "$value"
}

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
  VENUE_ID=$(json 'd.id ?? ""')
  [ -n "$VENUE_ID" ] || die "submitVenue answered no id"
}

# getVenue of $VENUE_ID, as Events on the internal listener.
read_venue() {
  expect GET "$LOCAL_INTERNAL_URL/venues/$VENUE_ID" 200 "\"id\":\"$VENUE_ID\"" -H 'x-service-name: events'
}

# requestBooking for a new Event, as Events on the internal listener; leaves the Event's id in $EVENT_ID.
request_booking() {
  EVENT_ID=$(uuid)
  expect POST "$LOCAL_INTERNAL_URL/bookings" 201 '"amount"' -H 'x-service-name: events' -H 'content-type: application/json' \
    --data "{\"eventId\":\"$EVENT_ID\",\"promoterId\":\"$(uuid)\",\"venueId\":\"$VENUE_ID\",\"firstDay\":\"2030-06-10\",\"lastDay\":\"2030-06-11\"}"
}

step_ops() {
  local vm
  vm=$(token DEMO_VENUE_MANAGER_TOKEN)
  submit_venue
  read_venue
  request_booking
  expect GET "$LOCAL_PUBLIC_URL/venues/$VENUE_ID/availability?firstDay=2030-06-10&lastDay=2030-06-12" 200 \
    '"takenDays":["2030-06-10"' -H "authorization: Bearer $vm"
}

# I5: run from a fresh clone started with a single `docker compose up`; down and up keep the data.
# `down` without -v removes the containers and keeps the named volumes, so the same Venue id is read twice.
step_compose() {
  submit_venue
  read_venue
  echo '  docker compose down'
  compose down || die "docker compose down failed"
  echo '  docker compose up -d --wait'
  compose up -d --wait || die "docker compose up failed"
  until_true 30 'Places to answer again' curl -s -o /dev/null --max-time 2 "$LOCAL_INTERNAL_URL/health/live"
  read_venue
}

# Each answered status must be one openapi.yaml lists for the operation; bodies are checked by their fields.
step_openapi() {
  expect GET "$LOCAL_INTERNAL_URL/venues" 200 '[' -H 'x-service-name: events'
  spec_lists /venues get "$STATUS"
  expect GET "$LOCAL_INTERNAL_URL/venues/$(uuid)" 404 '"status":404' -H 'x-service-name: events'
  spec_lists '/venues/{venueId}' get "$STATUS"
  [[ $BODY == *'"type":'* && $BODY == *'"title":'* ]] || die "getVenue's 404 is not a Problem: $BODY"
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

# The Event's Bookings are gone.
bookings_gone() { call GET "$LOCAL_INTERNAL_URL/bookings?eventId=$EVENT_ID" -H 'x-service-name: events' && [ "$BODY" = '[]' ]; }

# Plays G2: publishes EventCancelled on `events`; Places' queue g5.event-cancelled removes the Booking.
step_event() {
  submit_venue
  request_booking
  expect GET "$LOCAL_INTERNAL_URL/bookings?eventId=$EVENT_ID" 200 "\"eventId\":\"$EVENT_ID\"" -H 'x-service-name: events'
  local message
  message="{\"messageId\":\"$(uuid)\",\"type\":\"EventCancelled\",\"occurredAt\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"schemaVersion\":1,\"payload\":{\"eventId\":\"$EVENT_ID\"}}"
  rabbit POST exchanges/%2F/events/publish \
    "{\"properties\":{\"content_type\":\"application/json\"},\"routing_key\":\"EventCancelled\",\"payload\":\"${message//\"/\\\"}\",\"payload_encoding\":\"string\"}"
  [[ $BODY == *'"routed":true'* ]] || die "EventCancelled was routed to no queue: $BODY"
  echo '  published EventCancelled on exchange events'
  until_true "$EVENT_TIMEOUT" 'Places to remove the Booking' bookings_gone
  expect GET "$LOCAL_INTERNAL_URL/bookings?eventId=$EVENT_ID" 200 '[]' -H 'x-service-name: events'
}

# I7: the one earlier CI run verified to have failed the gate on a failing test, not on lint, the secret scan
# or the runner (report Sec. "Continuous integration (I7)"). Its test job failed on an assertion.
CI_GATE_FAILURE_RUN=49141166944

step_ci() {
  local sha runs run state gate issues prs
  cd "$ROOT"
  # I7: the CI run for main's latest commit is green. An older green run on main does not count.
  sha=$(gh api 'repos/{owner}/{repo}/commits/main' --jq .sha) || die "gh could not read main's latest commit"
  runs=$(gh run list --workflow ci.yml --branch main --commit "$sha" --json databaseId,status,conclusion) ||
    die "gh could not list the CI runs"
  run=$(jq -r '.[0].databaseId // empty' <<<"$runs")
  [ -n "$run" ] || die "no CI run for main's latest commit $sha"
  state=$(jq -r '.[0] | "\(.status) \(.conclusion)"' <<<"$runs")
  [ "$state" = 'completed success' ] || die "CI run $run for main's latest commit $sha is not green: $state"
  echo "  green: CI run $run for main's latest commit $sha"
  gh run view "$run" || die "gh could not open run $run"
  # I7: the failed-gate run qualifies only if its test step failed and its log shows a failing test or
  # coverage below 50%. Newer failed runs are not searched: they may have failed on lint or the runner.
  # gh prints the log's colour codes with a literal ^[; grep reads it all, so pipefail sees no SIGPIPE.
  gate=$(gh run view "$CI_GATE_FAILURE_RUN" --json conclusion,jobs) ||
    die "the failed-gate run $CI_GATE_FAILURE_RUN is missing (see report Sec. Continuous integration)"
  jq -e '.conclusion == "failure" and any(.jobs[].steps[]; (.name | test("coverage gate")) and .conclusion == "failure")' \
    <<<"$gate" >/dev/null || die "the failed-gate run $CI_GATE_FAILURE_RUN does not qualify: its test step did not fail"
  gh run view "$CI_GATE_FAILURE_RUN" --log-failed | sed 's/\^\[\[[0-9;]*m//g' |
    grep -E 'Tests +[0-9]+ failed|Coverage for .* does not meet .* threshold' >/dev/null ||
    die "the failed-gate run $CI_GATE_FAILURE_RUN does not qualify: its log shows no failing test or coverage below 50%"
  echo "  failed gate: CI run $CI_GATE_FAILURE_RUN, a failing test in Tests & Coverage"
  gh run view "$CI_GATE_FAILURE_RUN" || die "gh could not open run $CI_GATE_FAILURE_RUN"
  command -v gitleaks >/dev/null || die "gitleaks is not installed"
  gitleaks git --no-banner --redact || die "the secret scan found a secret in the git history"
  issues=$(gh issue list --state all --limit 10) || die "gh could not list the issues"
  [ -n "$issues" ] || die "no issues"
  echo "$issues"
  prs=$(gh pr list --state merged --limit 10) || die "gh could not list the pull requests"
  [ -n "$prs" ] || die "no merged pull requests"
  echo "$prs"
  # I8: the share of changes through PRs, commits per member and issue assignments at GitHub's main.
  bash "${DEMO_PM_EVIDENCE:-$ROOT/scripts/pm-evidence.sh}" "$sha" || die "the project management check failed"
}

step_integrated() {
  local group4=${DEMO_GROUP4_DIR:-"$ROOT/../group4"}
  cd "$group4" || die "set DEMO_GROUP4_DIR to the Group 4 checkout containing compose.integration.yaml"
  check_services "broker-init g1-migrate g2-event-migrate g2-promoter-migrate" \
    -p dcn-integration -f compose.integration.yaml <<'FIGURE'
gateway Gateway (G4)
users Users (G4)
broker Broker (G4)
g1-reviews Reviews (G1)
g2-event-api Events API (G2)
g2-event-worker Events worker (G2)
g3-ticketing Tickets (G3)
g3-billing Billing (G3)
g5-places Places (G5, shared)
FIGURE
  require_stack integrated
}

CURRENT_STEP=''
on_step_exit() {
  local status=$?
  if [ "$status" -ne 0 ] && [ -n "$CURRENT_STEP" ]; then
    echo "FAIL $CURRENT_STEP" >&2
  fi
}

run_step() {
  local name=$1 r stack
  r=$(row "$name") || die "unknown step '$name' (see: demo.sh plan)"
  stack=$(echo "$r" | awk '{ print $2 }')
  echo "RUN $name ($stack)"
  CURRENT_STEP="$name ($stack)"
  trap on_step_exit EXIT
  # Wait for the step's own cleanup (r1's iptables rule) before exiting on a signal.
  trap 'exit 143' TERM HUP
  (
    # Report missing services even if the integrated Gateway itself is down.
    if [ "$stack" != integrated ]; then require_stack "$stack"; fi
    case $name in ops|compose|security|event|r2|traffic|o2) prepare_local_tokens "$name" ;; esac
    if declare -F "step_$name" >/dev/null; then
      "step_$name"
    else
      die "step '$name' is not written yet"
    fi
  )
  CURRENT_STEP=''
  trap - EXIT TERM HUP
  echo "PASS $name"
}

case ${1:-plan} in
  setup) setup_accounts ;;
  plan)
    printf '%-15s %-11s %-9s %-5s %s\n' STEP STACK ITEM SAFE 'WHAT IT RUNS'
    rows | while read -r name stack item safe what; do
      printf '%-15s %-11s %-9s %-5s %s\n' "$name" "$stack" "$item" "$safe" "$what"
    done
    ;;
  rehearse)
    stack_filter=${2:-}
    case $stack_filter in
      '' | local | prod | integrated) ;;
      *) die "unknown stack '$stack_filter'" ;;
    esac
    for name in $(rows | awk -v st="$stack_filter" '$4 == "yes" && (st == "" || $2 == st) { print $1 }'); do
      run_step "$name"
    done
    ;;
  *) run_step "$1" ;;
esac
