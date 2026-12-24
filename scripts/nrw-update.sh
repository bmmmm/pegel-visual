#!/usr/bin/env bash
# The daily LANUK NRW mirror, run by a systemd user timer on the home server
# since 2026-12-24. Before that it was the schedule of
# .github/workflows/nrw-update.yml.
#
# Why it moved: between the green run of 2026-12-22 22:25 UTC and the red one of
# 2026-12-23 22:10 UTC the state's network began to answer Europe only. Measured
# 2026-12-24 with check-host.net against hochwasserportal.nrw:443: every node in
# DE, AT, CH, FR, IT, NL, PL, ES, SE and other European countries connected, and
# every node in the US, Brazil, India, Japan, Singapore, Israel, Turkey and
# Russia timed out; www.lanuk.nrw.de draws the same line. Both GitHub runs of
# that night timed out on connect while this server, inside the region, got HTTP
# 200 in 0.1 s. A retry cannot fix that, a machine inside the region can.
#
# Same steps, same order as the workflow, which stays as a manual fallback
# (tests/nrw-update-sh.test.mjs compares the two): collect, bake the rain field,
# bake the response class, gate, push `nrw`, push `nrw-hires`, dispatch the
# deploy. Nothing is pushed unless the gate is green. The degraded fine series
# is reported by data-freshness.yml from the pushed runs.json, because that
# report keeps its state in the comments of GitHub's own bot.
#
# The two data branches are clones under tmp-nrw/ (ignored), reset to GitHub at
# every start: the branch is the truth, a half-finished run leaves nothing
# behind. A branch that cannot be cloned stops the run. It is never started
# over as an orphan here: the source window rolls, so the days before it exist
# on these branches alone.
#
# Outcome line: every run ends with one `nrw-update.sh: ok|failed: ...` line on
# stderr. No function here is called from an `if` or a `||`: there bash ignores
# set -e for the whole body (the trap collect-hires.sh fell into).
set -euo pipefail
export PATH="$HOME/.local/bin:$PATH"

cd "$(dirname "${BASH_SOURCE[0]}")/.."
WORK=tmp-nrw
GH_REPO_SLUG=bmmmm/pegel-visual
DATA_URL="${NRW_DATA_URL:-https://github.com/$GH_REPO_SLUG.git}"
NRW="$WORK/nrw-branch"
HIRES="$WORK/nrw-hires-branch"

step='tool check'
pushed=''
finish() {
  local rc=$?
  if [ "$rc" -eq 0 ]; then
    printf 'nrw-update.sh: ok: %s\n' "${pushed:-no changes}" >&2
  else
    printf 'nrw-update.sh: failed: %s (exit %s); pushed before that: %s\n' "$step" "$rc" "${pushed:-nothing}" >&2
  fi
}
trap finish EXIT

for tool in node git gh; do
  command -v "$tool" >/dev/null || { printf '%s not on PATH (%s)\n' "$tool" "$PATH" >&2; exit 1; }
done

mount_branch() { # <branch> <dir>
  step="mount $1"
  if [ ! -d "$2/.git" ]; then
    mkdir -p "$WORK"
    git clone --quiet --origin github --depth 1 --single-branch --branch "$1" "$DATA_URL" "$2"
  fi
  git -C "$2" fetch --quiet --depth 1 github "$1"
  git -C "$2" reset --quiet --hard FETCH_HEAD
  git -C "$2" clean -qfd
}

push_branch() { # <branch> <dir>
  step="push $1"
  git -C "$2" add "$1"
  if git -C "$2" diff --cached --quiet; then
    printf '%s: no changes\n' "$1"
    return 0
  fi
  git -C "$2" commit --quiet -m "$1: mirror $(date -u +%Y-%m-%d)"
  git -C "$2" push --quiet github "HEAD:$1"
  pushed="${pushed:+$pushed, }$1 $(git -C "$2" rev-parse --short HEAD)"
}

mount_branch nrw "$NRW"
mount_branch nrw-hires "$HIRES"

step='collect'
node scripts/fetch-nrw-archive.mjs --out "$NRW/nrw" --out-hires "$HIRES/nrw-hires"
step='bake the rain field'
node scripts/build-nrw-precip.mjs --tree "$NRW/nrw"
step='bake the response class'
node scripts/build-nrw-hourly-lag.mjs --tree "$NRW/nrw" --hires "$HIRES/nrw-hires" --report
step='consistency gate'
node scripts/check-nrw-consistency.mjs --tree "$NRW/nrw" --git "$NRW" --hires "$HIRES/nrw-hires"

push_branch nrw "$NRW"
nrw_pushed="$pushed"
push_branch nrw-hires "$HIRES"

# a push to a data branch cannot trigger pages.yml itself (no workflow files on
# it), and `nrw-hires` is never deployed
if [ -n "$nrw_pushed" ]; then
  step='dispatch the pages deploy'
  gh workflow run pages.yml --repo "$GH_REPO_SLUG" --ref main
fi
