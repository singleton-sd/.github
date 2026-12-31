#!/usr/bin/env bash
# Tests for scripts/npm-publish-visibility.sh and its step in
# actions/npm-publish (.github#515), with a stubbed gh. No network.
set -euo pipefail
cd "$(dirname "$0")/.."

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

mkdir "$T/bin"
# gh api --hostname github.com <path> --jq <filter>: applies the real filter to $GH_JSON.
cat > "$T/bin/gh" <<'STUB'
#!/usr/bin/env bash
echo "$*" >> "$GH_LOG"
if [ "$(wc -l < "$GH_LOG")" -le "${GH_FAILS:-0}" ]; then echo "HTTP 502" >&2; exit 1; fi
[ "$1 $2 $3 $4 $5" = "api --hostname github.com repos/singleton-sd/kit --jq" ] || exit 9
printf '%s' "$GH_JSON" | jq -r "$6"
STUB
printf '#!/bin/sh\nexit 0\n' > "$T/bin/sleep"
chmod +x "$T/bin/gh" "$T/bin/sleep"

# run <json> [NAME=value...]: status in rc, log in $T/out
run() {
  local json="$1"; shift
  : > "$T/log"
  rc=0
  env GH_JSON="$json" GH_LOG="$T/log" PATH="$T/bin:$PATH" REPOSITORY=singleton-sd/kit DRY_RUN=false "$@" \
    bash scripts/npm-publish-visibility.sh > "$T/out" 2>&1 || rc=$?
}

run '{"private":false,"visibility":"public"}'
[ "$rc" = 0 ] || fail "a public repo must pass: $(cat "$T/out")"
if grep -q '^::' "$T/out"; then fail "a public repo needs no message: $(cat "$T/out")"; fi

for v in private internal; do
  run "{\"private\":true,\"visibility\":\"$v\"}"
  [ "$rc" = 1 ] || fail "a $v repo must fail"
  grep -q "^::error::singleton-sd/kit is $v" "$T/out" || fail "the error must say $v: $(cat "$T/out")"
  run "{\"private\":true,\"visibility\":\"$v\"}" DRY_RUN=true
  [ "$rc" = 0 ] || fail "a dry run in a $v repo must go on"
  grep -q '^::warning::Dry run: a real run would stop here' "$T/out" || fail "the dry run must say that a real run would stop: $(cat "$T/out")"
  # Only exactly true is a dry run.
  for d in "" True 1 " true"; do
    run "{\"private\":true,\"visibility\":\"$v\"}" DRY_RUN="$d"
    [ "$rc" = 1 ] || fail "dry_run '$d' must not pass a $v repo"
  done
done

# Unreadable or contradictory answers stop, dry run or not.
for json in '{}' '{"visibility":"public"}' '{"private":true,"visibility":"public"}' '{"private":false,"visibility":"private"}' '{"private":false}' '{"private":"false","visibility":"public"}' '[]' 'not json' ''; do
  run "$json"
  [ "$rc" = 1 ] || fail "answer '$json' must fail"
  if [ "$json" = '{"private":true,"visibility":"public"}' ] || [ "$json" = '{"private":false,"visibility":"private"}' ]; then continue; fi
  run "$json" DRY_RUN=true
  [ "$rc" = 1 ] || fail "answer '$json' must fail a dry run too"
  grep -q '^::error::Could not read the visibility' "$T/out" || fail "no error for '$json': $(cat "$T/out")"
done

# A short GitHub error is retried; a lasting one stops.
run '{"private":false,"visibility":"public"}' GH_FAILS=2
[ "$rc" = 0 ] || fail "two failed reads must be retried: $(cat "$T/out")"
run '{"private":false,"visibility":"public"}' GH_FAILS=3
[ "$rc" = 1 ] || fail "a lasting API error must fail"
[ "$(wc -l < "$T/log")" = 3 ] || fail "expected 3 tries"

for r in "" kit "singleton-sd/kit/x" $'singleton-sd/kit\n::error::x'; do
  run '{"private":false,"visibility":"public"}' REPOSITORY="$r"
  [ "$rc" = 1 ] || fail "repository '$r' must fail"
  [ ! -s "$T/log" ] || fail "a bad repository name must not reach gh"
done

# No gh on the runner: says so at once.
mkdir "$T/nogh"; ln -s "$(command -v bash)" "$T/nogh/bash"
rc=0; REPOSITORY=singleton-sd/kit PATH="$T/nogh" bash scripts/npm-publish-visibility.sh > "$T/out" 2>&1 || rc=$?
if [ "$rc" != 1 ] || ! grep -q '^::error::npm-publish needs the GitHub CLI' "$T/out"; then fail "a missing gh must be named: $(cat "$T/out")"; fi

# The step runs first and always, names the repository itself, and is the
# only one that gets the token.
python3 -I - "$T/step.sh" <<'PY'
import sys
import yaml
steps = yaml.safe_load(open("actions/npm-publish/action.yml"))["runs"]["steps"]
s = steps[0]
assert "scripts/npm-publish-visibility.sh" in s["run"], "the visibility check must be the first step"
assert "if" not in s and "continue-on-error" not in s, "the check must always run and count"
env = s["env"]
assert env["REPOSITORY"] == "${{ github.repository }}", env
assert env["GH_TOKEN"] == "${{ github.token }}", env
assert env["DRY_RUN"] == "${{ inputs.dry_run }}", env
for other in steps[1:]:
    assert "github.token" not in str(other), other["name"]
open(sys.argv[1], "w").write(s["run"])
PY

# The step's own text, run as GitHub runs it: the script's failure must fail
# the step.
step() {
  rc=0
  : > "$T/log"
  env GH_JSON="$1" GH_LOG="$T/log" PATH="$T/bin:$PATH" REPOSITORY=singleton-sd/kit DRY_RUN=false \
    GITHUB_ACTION_PATH="$PWD/actions/npm-publish" \
    bash --noprofile --norc -eo pipefail "$T/step.sh" > "$T/out" 2>&1 || rc=$?
}
step '{"private":true,"visibility":"private"}'
if [ "$rc" != 1 ] || ! grep -q '^::error::singleton-sd/kit is private' "$T/out"; then fail "the step must stop a private repo (exit $rc): $(cat "$T/out")"; fi
step '{"private":false,"visibility":"public"}'
[ "$rc" = 0 ] || fail "the step must pass a public repo: $(cat "$T/out")"

echo "npm-publish-visibility tests passed"
