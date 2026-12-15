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
# Works with macOS's bash 3.2: no associative arrays, no mapfile.
set -euo pipefail

LOCAL_PUBLIC_URL=${DEMO_LOCAL_PUBLIC_URL:-http://localhost:8080}
LOCAL_INTERNAL_URL=${DEMO_LOCAL_INTERNAL_URL:-http://localhost:8081}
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
ops             local       I1,A2     no    pending: 3 operations picked from the report
openapi         local       I2        no    pending: 2 endpoints picked from openapi.yaml
security        local       I3        no    pending: no token 401, wrong role 403, valid 2xx
event           local       I6        no    pending: trigger an event and show the consumer react
r1              local       R1        no    pending: cause the failure behind the first resilience pattern
r2              local       R2        no    pending: cause the failure behind the second resilience pattern
traffic         local       O1        no    pending: send traffic and show the dashboard change
o2              local       O2        no    pending: use the second observability pattern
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
