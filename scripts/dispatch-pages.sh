#!/usr/bin/env bash
# Dispatch the Pages deploy after a push to a data branch, and try again when
# GitHub answers with an error.
#
# A data push cannot trigger pages.yml itself (the orphan branches carry no
# workflow files), so every job that writes a deployed branch dispatches it. On
# 2026-12-11 21:55 UTC that one call got an HTTP 500 after snapshot-update had
# pushed: no run was created, and the site stayed a slot behind the branch.
#
# Before every further try it looks for a dispatched run younger than its own
# start: an error answer does not prove that nothing was created, and a second
# dispatch would cancel the first one's deploy halfway (pages.yml, concurrency).
#
#   scripts/dispatch-pages.sh          needs gh with a token that may write actions
#
# Env: GITHUB_REPOSITORY (set in Actions), DISPATCH_WAITS="15 45 90" seconds
# before the second, third and fourth try.
set -euo pipefail

repo="${GITHUB_REPOSITORY:-bmmmm/pegel-visual}"
read -r -a waits <<<"${DISPATCH_WAITS:-15 45 90}"
since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# created: a dispatched pages run since the start. A failing list call counts as
# "none": the next dispatch then says what is wrong.
created() {
  local n
  n="$(gh run list --repo "$repo" --workflow pages.yml --event workflow_dispatch \
         --created ">=$since" --limit 1 --json databaseId --jq length)" || return 1
  [ "$n" -gt 0 ]
}

for wait in "${waits[@]}" last; do
  if gh workflow run pages.yml --repo "$repo" --ref main; then exit 0; fi
  [ "$wait" != last ] || break
  printf 'dispatch-pages.sh: dispatch failed, next try in %s s\n' "$wait" >&2
  sleep "$wait"
  if created; then
    echo 'dispatch-pages.sh: the failed dispatch created a run after all' >&2
    exit 0
  fi
done
printf 'dispatch-pages.sh: failed: no deploy dispatched after %s tries\n' "$(( ${#waits[@]} + 1 ))" >&2
exit 1
