#!/usr/bin/env bash
# I8 evidence (report Sec. "Project management (I8)", docs/grilling/2026-12-15-rubric-traceability.md):
# the share of changes that reached main through pull requests, commits per member, and issue assignments.
#
#   scripts/pm-evidence.sh [REV]
#
# REV defaults to origin/main, which must then match GitHub's main: run `git fetch` first. Pass an older
# revision (e.g. dcd3033) to recount an earlier snapshot. Run it inside the repository's clone.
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
# Exits non-zero when the history is incomplete, the full-history share is 80% or less, or a member
# has no commits. Issues without an assignee and members with none assigned are listed, not failed.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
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

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# --- Incomplete history ---
git rev-parse --git-dir >/dev/null 2>&1 || die "not inside a Git repository: run it in the repository's clone"
[ "$(git rev-parse --is-shallow-repository)" = false ] ||
  die "the clone is shallow, so the history is incomplete: run git fetch --unshallow"
sha=$(git rev-parse --verify --quiet "$REV^{commit}") || die "unknown revision $REV: run git fetch"
if [ "$REV" = origin/main ]; then
  remote=$(gh api 'repos/{owner}/{repo}/commits/main' --jq .sha) || die "gh could not read GitHub's main"
  [ "$remote" = "$sha" ] || die "origin/main is $sha but GitHub's main is $remote: run git fetch"
fi
base=$(git rev-parse --verify --quiet "$DELIVERY2_BASE^{commit}") || die "unknown Delivery 2 base $DELIVERY2_BASE"
git rev-list --first-parent "$sha" | grep -x "$base" >/dev/null ||
  die "the Delivery 2 base $DELIVERY2_BASE is not a first-parent commit of $REV"

# --- GitHub evidence: every merged pull request, all pages ---
gh api --paginate 'repos/{owner}/{repo}/pulls?state=closed&per_page=100' \
  --jq '.[] | select(.merged_at != null) | .number' >"$TMP/merged" || die "gh could not list the pull requests"
[ -s "$TMP/merged" ] || die "GitHub lists no merged pull requests"
gh api --paginate 'repos/{owner}/{repo}/issues?state=all&per_page=100' \
  --jq '.[] | select(.pull_request == null) | "\(.number) \(.state) \([.assignees[].login] | join(","))"' \
  >"$TMP/issues" || die "gh could not list the issues"

# classify RANGE: prints "pr|direct|uncertain<TAB>short sha<TAB>subject" for each first-parent change,
# oldest first, so a later change naming an already counted PR is the uncertain one.
classify() {
  git log --first-parent --reverse --format='%h%x09%s' "$1" | awk -F'\t' -v merged="$TMP/merged" '
    BEGIN { while ((getline n < merged) > 0) ok[n] = 1 }
    {
      n = ""
      if (match($2, /^Merge pull request #[0-9]+ /)) n = substr($2, RSTART + 20, RLENGTH - 21)
      else if (match($2, /\(#[0-9]+\)$/)) n = substr($2, RSTART + 2, RLENGTH - 3)
      kind = n == "" ? "direct" : (ok[n] && !seen[n]++ ? "pr" : "uncertain")
      print kind "\t" $1 "\t" $2
    }'
}

classify "$sha" >"$TMP/full"
classify "$base..$sha" >"$TMP/d2"

# row LABEL FILE: prints a table row; returns 1 unless the share is strictly greater than 80%.
row() {
  local prs all pass=no
  prs=$(grep -c '^pr' "$2" || true)
  all=$(wc -l <"$2" | tr -d ' ')
  [ $((prs * 100)) -gt $((all * 80)) ] && pass=yes
  awk -v l="$1" -v p="$prs" -v a="$all" -v ok="$pass" \
    'BEGIN { printf "%-28s %5d %8d %8.2f%%  %s\n", l, p, a, (a ? 100 * p / a : 0), ok }'
  [ "$pass" = yes ]
}

echo "Project management (I8) at $(git rev-parse --short "$sha") ($REV) on $(date +%Y-%m-%d)"
echo "GitHub lists $(wc -l <"$TMP/merged" | tr -d ' ') merged pull requests."
echo
printf '%-28s %5s %8s %9s  %s\n' History PRs Changes Share '>80%'
full_ok=yes
row 'Full history' "$TMP/full" || full_ok=no
row "Delivery 2 (after $DELIVERY2_BASE)" "$TMP/d2" || true
echo
echo 'Direct changes (full history):'
awk -F'\t' '$1 == "direct" { print "  " $2 "  " $3 }' "$TMP/full"
if grep -q '^uncertain' "$TMP/full"; then
  echo 'Uncertain matches, counted as direct (the subject names no merged PR, or one counted already):'
  awk -F'\t' '$1 == "uncertain" { print "  " $2 "  " $3 }' "$TMP/full"
fi

echo
echo "Commits per member (every commit of $REV; .mailmap merges each member's aliases):"
git log --no-merges --format='%aN%x09%s' "$sha" >"$TMP/subjects"
git log --format='%aN' "$sha" | sort | uniq -c >"$TMP/authors"
members_ok=yes
while read -r login name; do
  commits=$(awk -v n="$name" '{ c = $1; sub(/^ *[0-9]+ /, ""); if ($0 == n) print c }' "$TMP/authors")
  assigned=$(awk -v l="$login" '{ k = split($3, a, ","); for (i = 1; i <= k; i++) if (a[i] == l) c++ } END { print c + 0 }' "$TMP/issues")
  echo "  $name (@$login): commits ${commits:-0}, issues assigned $assigned"
  awk -F'\t' -v n="$name" '$1 == n && c++ < 2 { print "    e.g. " $2 }' "$TMP/subjects"
  [ -n "$commits" ] || { echo "    gap: no commits"; members_ok=no; }
  [ "$assigned" -gt 0 ] || echo "    gap: no issue assigned"
done <<<"$MEMBERS"
cut -d' ' -f2- <<<"$MEMBERS" >"$TMP/names"
others=$(awk 'NR == FNR { member[$0] = 1; next }
  { c = $1; sub(/^ *[0-9]+ /, ""); if (!member[$0]) print "  " $0 ": " c " commits" }' "$TMP/names" "$TMP/authors")
[ -z "$others" ] || { echo 'Authors who are not members (add an alias to .mailmap if they are):'; echo "$others"; }

echo
total=$(wc -l <"$TMP/issues" | tr -d ' ')
unassigned=$(awk '$3 == "" { printf " #%s (%s)", $1, $2 }' "$TMP/issues")
echo "Issues: $total, $((total - $(awk '$3 == ""' "$TMP/issues" | wc -l))) with an assignee."
[ -z "$unassigned" ] || echo "  gap: without an assignee:$unassigned"

[ "$full_ok" = yes ] || die "the full history's share of changes through pull requests is not more than 80%"
[ "$members_ok" = yes ] || die "a member has no commits"
