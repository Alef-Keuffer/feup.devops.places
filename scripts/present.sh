#!/usr/bin/env bash
# Presenter controls for the existing runbook. Compatible with macOS Bash 3.2.
set -euo pipefail
cd "$(dirname "$0")/.."

usage() {
  cat <<'HELP'
Usage: ./scripts/present.sh [--local | --full] [--from STEP] [-d] [--preview]
  default    Live production booking, cancellation and broker outage, then local resilience and observability
  --local    Local replica failure and observability only
  --full     All steps in demo.sh plan order
  --from     Start at the named step in the selected programme
  -d         Disable simulated typing. Commands still run.
  --preview  Print the programme without running any demo or contacting services
  Enter reveals a command, Enter runs it. Type s to skip or q to quit at either prompt.
HELP
}

cue() {
  case "$1" in
    scenario) echo 'Book a concert venue through the Gateway. What happens when the manager cancels?' ;;
    health) echo 'Switch to the local stack and check that Places is alive.' ;;
    ops) echo 'Create a venue, book it and check availability. Take the examiners’ requests here.' ;;
    compose) echo 'Restart the local stack. Does the venue survive?' ;;
    openapi) echo 'Compare the live responses with Swagger and run the two endpoints chosen.' ;;
    security) echo 'Same venue, three callers. Watch for 401, 403 and 201.' ;;
    event) echo 'Send EventCancelled and check the booking list before and after.' ;;
    r1) echo 'Cut production Places off the broker. Can we still confirm a booking?' ;;
    r2) echo 'Kill one local replica under load, then compare a graceful stop.' ;;
    traffic) echo 'Open Grafana. Watch request rate, errors and p95 latency as traffic arrives.' ;;
    o2) echo 'Follow one booking from database write to publication in Loki.' ;;
    ci) echo 'Show both CI outcomes, scan history for secrets and show the merged work.' ;;
    diagram) echo 'Open Figure 3. Show Nginx, both Places replicas and PostgreSQL on the local stack.' ;;
    data) echo 'Compare a Reviews rating with the copy served by Places.' ;;
    communication) echo 'Watch a synchronous booking request produce BookingConfirmed.' ;;
    tokens) echo 'Compare the roles issued by Users for our two accounts.' ;;
    integrated) echo 'Return to Figure 3 on the integrated stack. Show the Gateway, Users, broker, Reviews, Events, Tickets and Billing.' ;;
  esac
}

mode=short
preview=no
typing=yes
start=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --local) mode=local ;;
    --full) mode=full ;;
    --preview) preview=yes ;;
    -d) typing=no ;;
    --from) shift; start=${1:?--from requires a step} ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
  shift
done

plan=$(./scripts/demo.sh plan)
case "$mode" in
  full) steps=$(echo "$plan" | awk 'NR > 1 {print $1}') ;;
  short) steps='scenario r1 r2 traffic o2' ;;
  local) steps='r2 traffic o2' ;;
esac
if [ -n "$start" ]; then
  steps=$(printf '%s\n' $steps | awk -v first="$start" '$1 == first {show=1} show')
  [ -n "$steps" ] || { echo "Unknown step for $mode programme: $start" >&2; exit 2; }
fi

prompt() {
  while true; do
    printf '%s' "$1"
    IFS= read -r answer || exit 0
    case "$answer" in
      '') return 0 ;;
      s) return 1 ;;
      q) exit 0 ;;
      *) echo 'Enter to continue, s to skip, q to quit.' ;;
    esac
  done
}

if [ "$preview" = no ]; then
  [ -t 0 ] || { echo 'Live presentation requires a terminal. Use --preview for a walkthrough.' >&2; exit 2; }
  echo 'Enter reveals a command, Enter runs it. Type s to skip or q to quit.'
fi
for step in $steps; do
  stack=$(echo "$plan" | awk -v name="$step" '$1 == name {print $2}')
  # The rubric items this step evidences, from the ITEM column of demo.sh plan ("-" for none).
  items=$(echo "$plan" | awk -v name="$step" '$1 == name && $3 != "-" {gsub(",", ", ", $3); print "Rubric " $3 ": "}')
  printf '\n# [%s] %s%s\n' "$stack" "$items" "$(cue "$step")"
  cmd="./scripts/demo.sh $step"
  if [ "$preview" = yes ]; then
    echo "places $ $cmd"
    continue
  fi
  prompt 'Enter to reveal ' || continue
  printf 'places $ '
  if [ "$typing" = yes ]; then
    for ((i=0; i<${#cmd}; i++)); do
      printf '%s' "${cmd:i:1}"
      sleep 0.025
    done
  else
    printf '%s' "$cmd"
  fi
  prompt ' ' || continue
  if ! PLACES_PRESENTING=1 ./scripts/demo.sh "$step"; then
    echo "Step failed. Check the output before retrying with $cmd." >&2
    [ "$step" != scenario ] || echo 'Check for unfinished production data before repeating the scenario.' >&2
    exit 1
  fi
done
