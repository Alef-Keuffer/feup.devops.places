#!/usr/bin/env bash
# I8 evidence (report Sec. "Project management (I8)", docs/grilling/2026-12-15-rubric-traceability.md):
# the share of changes that reached main through pull requests, commits per member, and issue assignments.
#
#   scripts/pm-evidence.sh [--markdown] [REV]
#
# REV defaults to origin/main, which must then match GitHub's main: run `git fetch` first. Pass an older
# revision (e.g. dcd3033) to recount an earlier snapshot. Run it inside the repository's clone.
# --markdown prints the report's figures instead, for report/pm-evidence.lua, which puts them in the PDF.
# Read-only: it reads the local Git history and asks GitHub through gh; it changes neither.
# Needs git, gh (logged in) and awk. Works with macOS's bash 3.2.
# PM_DELIVERY2_BASE overrides the commit after which Delivery 2 starts (default aaacfc5).
#
# How it counts. Each first-parent commit of REV is one change, the initial commit included. A change
# came through a pull request when its subject names one that GitHub lists as merged:
# `Merge pull request #N ...` for a merge commit, or a trailing `(#N)` for a squash merge. The history was
# rewritten, so GitHub's merge commit ids no longer match and only the subject links a change to its PR.
# A subject that names #N when GitHub lists no merged PR #N, or names a PR an earlier change already
# counted, is an uncertain match: it counts as a direct change and is listed for a person to check.
# The share passes only when strictly greater than 80%, compared in integers before any rounding.
# Exits non-zero when the history is incomplete. Without --markdown it also exits non-zero when the
# full-history share is 80% or less or a member has no commits; with it, the report shows the figures as
# they are. Issues without an assignee and members with none assigned are listed, not failed.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
FORMAT=text
if [ "${1:-}" = --markdown ]; then FORMAT=markdown; shift; fi
REV=${1:-origin/main}
# Delivery 2 starts after the merge of PR #52, which closed Delivery 1.
DELIVERY2_BASE=${PM_DELIVERY2_BASE:-aaacfc5}
# One line per member: GitHub login, then the name .mailmap gives every alias of theirs.
MEMBERS='Alef-Keuffer Alef Keuffer
daaniellaleon Daniella De León
almahmudsarker Al Mahmud Sarker
SergioAlmeida29 Sergio Miguel Cardoso Almeida
APimenta4 Afonso da Cruz Pimenta'

die() { echo "pm-evidence.sh: $*" >&2; exit 1; }
# Always this repository's .mailmap, so aliases merge the same way whatever the working tree holds.
git() { command git -c mailmap.file="$ROOT/.mailmap" "$@"; }
lines() { wc -l <"$1" | tr -d ' '; }

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# --- Incomplete history ---
git rev-parse --git-dir >/dev/null 2>&1 || die "not inside a Git repository: run it in the repository's clone"
[ "$(git rev-parse --is-shallow-repository)" = false ] ||
  die "the clone is shallow, so the history is incomplete: run git fetch --unshallow"
sha=$(git rev-parse --verify --quiet "$REV^{commit}") || die "unknown revision $REV: run git fetch"
short=$(git rev-parse --short "$sha")
if [ "$REV" = origin/main ]; then
  remote=$(gh api 'repos/{owner}/{repo}/commits/main' --jq .sha) || die "gh could not read GitHub's main"
  [ "$remote" = "$sha" ] || die "origin/main is $sha but GitHub's main is $remote: run git fetch"
fi
base=$(git rev-parse --verify --quiet "$DELIVERY2_BASE^{commit}") || die "unknown Delivery 2 base $DELIVERY2_BASE"
git rev-list --first-parent "$sha" | grep -x "$base" >/dev/null ||
  die "the Delivery 2 base $DELIVERY2_BASE is not a first-parent commit of $REV"

# --- GitHub evidence: every merged pull request and issue, all pages ---
gh api --paginate 'repos/{owner}/{repo}/pulls?state=closed&per_page=100' \
  --jq '.[] | select(.merged_at != null) | .number' >"$TMP/merged" || die "gh could not list the pull requests"
[ -s "$TMP/merged" ] || die "GitHub lists no merged pull requests"
gh api --paginate 'repos/{owner}/{repo}/issues?state=all&per_page=100' \
  --jq '.[] | select(.pull_request == null) | "\(.number) \(.state) \([.assignees[].login] | join(","))"' \
  >"$TMP/issues.raw" || die "gh could not list the issues"
sort -n "$TMP/issues.raw" >"$TMP/issues"

# --- Changes ---
# classify RANGE: prints "pr|direct|uncertain<TAB>sha<TAB>subject" for each first-parent change,
# oldest first, so a later change naming an already counted PR is the uncertain one.
classify() {
  git log --first-parent --reverse --format='%H%x09%s' "$1" | awk -F'\t' -v merged="$TMP/merged" '
    BEGIN { while ((getline pr < merged) > 0) is_merged[pr] = 1 }
    {
      n = ""
      if (match($2, /^Merge pull request #[0-9]+ /)) n = substr($2, RSTART + 20, RLENGTH - 21)
      else if (match($2, /\(#[0-9]+\)$/)) n = substr($2, RSTART + 2, RLENGTH - 3)
      kind = n == "" ? "direct" : (is_merged[n] && !counted[n]++ ? "pr" : "uncertain")
      print kind "\t" $1 "\t" $2
    }'
}
classify "$sha" >"$TMP/full"
classify "$base..$sha" >"$TMP/delivery2"

# share FILE: prints "PRs changes percentage yes|no", yes only when strictly greater than 80%.
share() {
  local prs all
  prs=$(grep -c '^pr' "$1" || true)
  all=$(lines "$1")
  awk -v p="$prs" -v a="$all" -v ok="$([ $((prs * 100)) -gt $((all * 80)) ] && echo yes || echo no)" \
    'BEGIN { printf "%d %d %.2f%% %s\n", p, a, (a ? 100 * p / a : 0), ok }'
}
read -r full_prs full_all full_pct full_ok <<<"$(share "$TMP/full")"
read -r d2_prs d2_all d2_pct d2_ok <<<"$(share "$TMP/delivery2")"

# --- Members: "login<TAB>name<TAB>commits<TAB>issues assigned<TAB>latest sha<TAB>latest subject" ---
# Commits count every commit of REV, merges included, by the name .mailmap gives the author.
git log --format='%aN' "$sha" | sort | uniq -c | awk '{ c = $1; sub(/^ *[0-9]+ /, ""); print $0 "\t" c }' >"$TMP/authors"
git log --no-merges --format='%aN%x09%H%x09%s' "$sha" >"$TMP/subjects"
while read -r login name; do
  commits=$(awk -F'\t' -v n="$name" '$1 == n { print $2 }' "$TMP/authors")
  assigned=$(awk -v l="$login" '{ k = split($3, a, ","); for (i = 1; i <= k; i++) if (a[i] == l) c++ } END { print c + 0 }' "$TMP/issues")
  latest=$(awk -F'\t' -v n="$name" '$1 == n { print $2 "\t" $3; exit }' "$TMP/subjects")
  printf '%s\t%s\t%s\t%s\t%s\n' "$login" "$name" "${commits:-0}" "$assigned" "$latest"
done <<<"$MEMBERS" >"$TMP/members"
others=$(awk -F'\t' 'NR == FNR { member[$2] = 1; next } !member[$1] { print "  " $1 ": " $2 " commits" }' \
  "$TMP/members" "$TMP/authors")
awk '$3 == ""' "$TMP/issues" >"$TMP/unassigned"
issues=$(lines "$TMP/issues")
unassigned=$(lines "$TMP/unassigned")

print_text() {
  echo "Project management (I8) at $short ($REV) on $(date +%Y-%m-%d)"
  echo "GitHub lists $(lines "$TMP/merged") merged pull requests."
  echo
  printf '%-28s %5s %8s %9s  %s\n' History PRs Changes Share '>80%'
  printf '%-28s %5d %8d %9s  %s\n' 'Full history' "$full_prs" "$full_all" "$full_pct" "$full_ok"
  printf '%-28s %5d %8d %9s  %s\n' "Delivery 2 (after $DELIVERY2_BASE)" "$d2_prs" "$d2_all" "$d2_pct" "$d2_ok"
  echo
  echo 'Direct changes (full history):'
  awk -F'\t' '$1 == "direct" { print "  " substr($2, 1, 7) "  " $3 }' "$TMP/full"
  if grep -q '^uncertain' "$TMP/full"; then
    echo 'Uncertain matches, counted as direct (the subject names no merged PR, or one counted already):'
    awk -F'\t' '$1 == "uncertain" { print "  " substr($2, 1, 7) "  " $3 }' "$TMP/full"
  fi
  echo
  echo "Commits per member (every commit of $REV; .mailmap merges each member's aliases):"
  while IFS=$'\t' read -r login name commits assigned _ _; do
    echo "  $name (@$login): commits $commits, issues assigned $assigned"
    awk -F'\t' -v n="$name" '$1 == n && c++ < 2 { print "    e.g. " $3 }' "$TMP/subjects"
    [ "$commits" -gt 0 ] || echo "    gap: no commits"
    [ "$assigned" -gt 0 ] || echo "    gap: no issue assigned"
  done <"$TMP/members"
  [ -z "$others" ] || { echo 'Authors who are not members (add an alias to .mailmap if they are):'; echo "$others"; }
  echo
  echo "Issues: $issues, $((issues - unassigned)) with an assignee."
  [ "$unassigned" -eq 0 ] || echo "  gap: without an assignee:$(awk '{ printf " #%s (%s)", $1, $2 }' "$TMP/unassigned")"
}

# The report's figures, in two parts that report/pm-evidence.lua puts in the divs #pm-share and #pm-members.
print_markdown() {
  local url when
  url=$(gh api 'repos/{owner}/{repo}' --jq .html_url) || die "gh could not read the repository's address"
  when=$(LC_ALL=C date '+%d %B %Y' | sed 's/^0//')
  # list SEP LAST: joins stdin's lines with SEP, and the last two with LAST.
  list() { awk -v sep="$1" -v last="$2" '{ a[NR] = $0 } END { for (i = 1; i <= NR; i++) printf "%s%s", a[i], (i == NR ? "" : i == NR - 1 ? last : sep) }'; }
  echo "We counted on $when, at revision [\`$short\`]($url/commit/$sha):"
  echo
  echo '| History | Through pull requests | All changes | Share |'
  echo '|---------|----------------------:|------------:|------:|'
  echo "| Full history | $full_prs | $full_all | $full_pct |"
  echo "| Delivery 2 (after \`$DELIVERY2_BASE\`) | $d2_prs | $d2_all | $d2_pct |"
  echo
  echo ": Changes that reached \`main\` through pull requests, at \`$short\` on $when. \\label{tab:pr-share}"
  echo
  printf 'Of the %s changes, %s reached `main` directly' "$full_all" "$((full_all - full_prs))"
  if grep -q '^uncertain' "$TMP/full"; then
    printf '. Uncertain matches among them: '
    awk -F'\t' -v u="$url" '$1 == "uncertain" { print "[`" substr($2, 1, 7) "`](" u "/commit/" $2 ") `` " $3 " ``" }' \
      "$TMP/full" | list '; ' '; and '
  fi
  echo '.'
  echo
  echo '<!-- pm-members -->'
  printf 'The counts at `%s` are ' "$short"
  awk -F'\t' '{ print $2 " " $3 }' "$TMP/members" | list ', ' ' and '
  printf '. Assigned issues: '
  awk -F'\t' '{ print $2 " " $4 }' "$TMP/members" | list ', ' ' and '
  printf '. The latest subject of each member: '
  awk -F'\t' -v u="$url" '$5 != "" { print "[`" substr($5, 1, 7) "`](" u "/commit/" $5 ") `` " $6 " `` (" $2 ")" }' \
    "$TMP/members" | list '; ' '; and '
  printf '. Of %s issues, %s have an assignee' "$issues" "$((issues - unassigned))"
  if [ "$unassigned" -gt 0 ]; then
    printf '. The %s without one are ' "$unassigned"
    awk -v u="$url" '{ print "[#" $1 "](" u "/issues/" $1 ") (" $2 ")" }' "$TMP/unassigned" | list ', ' ' and '
  fi
  echo '.'
}

"print_$FORMAT"
if [ "$FORMAT" = text ]; then
  [ "$full_ok" = yes ] || die "the full history's share of changes through pull requests is not more than 80%"
  ! awk -F'\t' '$3 == 0 { found = 1 } END { exit !found }' "$TMP/members" || die "a member has no commits"
fi
