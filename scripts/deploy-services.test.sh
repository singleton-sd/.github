#!/usr/bin/env bash
# Tests scripts/deploy-services.py (singleton-sd/.github#529): one and two
# services, a public repo, a bad file, and a bad spool app name.
# shellcheck disable=SC2015  # ok() always succeeds, so A && ok || bad is safe
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/deploy-services.py"
WF="$ROOT/.github/workflows/deploy-services.yml"
fail=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fail=1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
for app in api worker; do mkdir -p "$work/apps/$app" && echo '{}' >"$work/apps/$app/package.json"; done
mkdir -p "$work/apps/docs" "$work/deploy" # a folder without package.json is not built

PRIVATE=true
GITHUB_REPOSITORY=singleton-sd/tenancy-app
GITHUB_OUTPUT=""

# run <services.json content>: sets out and rc. Empty content removes the file.
run() {
  GITHUB_OUTPUT="$(mktemp)"
  export GITHUB_OUTPUT
  if [ -n "$1" ]; then printf '%s' "$1" >"$work/deploy/services.json"; else rm -f "$work/deploy/services.json"; fi
  out="$(env PRIVATE="${PRIVATE}" GITHUB_REPOSITORY="${GITHUB_REPOSITORY}" \
    GITHUB_OUTPUT="${GITHUB_OUTPUT}" python3 -I "$SCRIPT" "$work" 2>&1)"
  rc=$?
}

run '{"services": ["api"]}'
[ "$rc" = 0 ] && [ "$out" = "api" ] && grep -qx "app=tenancy-app" "$GITHUB_OUTPUT" \
  && grep -qx "services=api" "$GITHUB_OUTPUT" && ok "one service" || bad "one service: rc=$rc out=$out $(cat "$GITHUB_OUTPUT")"

run '{"services": ["api", "worker"]}'
[ "$rc" = 0 ] && [ "$out" = "api,worker" ] && grep -qx "app=tenancy-app" "$GITHUB_OUTPUT" \
  && grep -qx "services=api,worker" "$GITHUB_OUTPUT" && ok "two services" || bad "two services: rc=$rc out=$out $(cat "$GITHUB_OUTPUT")"

check() { # check <name> <json> <expected message part>
  run "$2"
  [ "$rc" = 1 ] && [[ "$out" == *"$3"* ]] && [ ! -s "$GITHUB_OUTPUT" ] && ok "$1" \
    || bad "$1: rc=$rc out=$out output=$(cat "$GITHUB_OUTPUT")"
}
check "missing file fails" "" "deploy/services.json is missing"
check "invalid JSON fails" '{"services": [' "not valid JSON"
check "a bare list fails" '["api"]' 'non-empty "services" list'
check "an empty list fails" '{"services": []}' 'non-empty "services" list'
check "a bad name fails" '{"services": ["API"]}' 'service "API" must match'
check "a path fails" '{"services": ["../api"]}' 'service "../api" must match'
check "a non-string fails" '{"services": [1]}' 'service 1 must match'
check "migrate is refused" '{"services": ["migrate"]}' 'service "migrate" must match'
check "a duplicate fails" '{"services": ["api", "api"]}' "service 'api' is listed twice"
check "a service with no app fails" '{"services": ["api", "bff"]}' "no apps/bff/package.json"
check "a folder the image does not build fails" '{"services": ["docs"]}' "no apps/docs/package.json"

PRIVATE=false
check "a public repo is refused" '{"services": ["api"]}' "this repo is public"
PRIVATE=
check "an unset PRIVATE is refused" '{"services": ["api"]}' "this repo is public"
PRIVATE=true

printf '%s' '{"services": ["api"]}' >"$work/deploy/services.json"
for repo in "singleton-sd/.github" "singleton-sd/API" "singleton-sd/-app" "singleton-sd/tenancy_app" "singleton-sd/tenancy.app"; do
  GITHUB_REPOSITORY="$repo"
  GITHUB_OUTPUT="$(mktemp)"
  out="$(env PRIVATE=true GITHUB_REPOSITORY="${GITHUB_REPOSITORY}" GITHUB_OUTPUT="${GITHUB_OUTPUT}" \
    python3 -I "$SCRIPT" "$work" 2>&1)"
  rc=$?
  name="${repo#*/}"
  [ "$rc" = 1 ] && [[ "$out" == *"must match"* ]] && [ ! -s "$GITHUB_OUTPUT" ] \
    && ok "bad app name ${name}" || bad "bad app name ${name}: rc=$rc out=$out"
done
GITHUB_OUTPUT="$(mktemp)"
out="$(env PRIVATE=true GITHUB_REPOSITORY= GITHUB_OUTPUT="${GITHUB_OUTPUT}" python3 -I "$SCRIPT" "$work" 2>&1)"
rc=$?
[ "$rc" = 1 ] && [[ "$out" == *"GITHUB_REPOSITORY is invalid"* ]] && [ ! -s "$GITHUB_OUTPUT" ] \
  && ok "empty GITHUB_REPOSITORY" || bad "empty GITHUB_REPOSITORY: rc=$rc out=$out"
GITHUB_REPOSITORY=singleton-sd/tenancy-app

GITHUB_OUTPUT="$(mktemp)"
out="$(env PRIVATE=true GITHUB_REPOSITORY=singleton-sd/tenancy-app GITHUB_OUTPUT="${GITHUB_OUTPUT}" \
  DRY_RUN=yes python3 -I "$SCRIPT" "$work" 2>&1)"
rc=$?
[ "$rc" = 1 ] && [[ "$out" == *"dry_run must be true or false"* ]] && [ ! -s "$GITHUB_OUTPUT" ] \
  && ok "bad dry_run" || bad "bad dry_run: rc=$rc out=$out"

GITHUB_OUTPUT="$(mktemp)"
out="$(env PRIVATE=true GITHUB_REPOSITORY=singleton-sd/tenancy-app GITHUB_OUTPUT="${GITHUB_OUTPUT}" \
  SERVICES_FILE=../services.json python3 -I "$SCRIPT" "$work" 2>&1)"
rc=$?
[ "$rc" = 1 ] && [[ "$out" == *"outside working_directory"* ]] && [ ! -s "$GITHUB_OUTPUT" ] \
  && ok "services_file outside working_directory" || bad "escape services_file: rc=$rc out=$out"

one="$ROOT/tests/fixtures/deploy-services-one"
two="$ROOT/tests/fixtures/deploy-services-two"
GITHUB_OUTPUT="$(mktemp)"
out="$(env PRIVATE=true GITHUB_REPOSITORY=singleton-sd/tenancy-app GITHUB_OUTPUT="${GITHUB_OUTPUT}" \
  python3 -I "$SCRIPT" "$one" 2>&1)"
rc=$?
[ "$rc" = 0 ] && [ "$out" = "api" ] && grep -qx "services=api" "$GITHUB_OUTPUT" \
  && ok "fixture with one service" || bad "fixture one: rc=$rc out=$out"
GITHUB_OUTPUT="$(mktemp)"
out="$(env PRIVATE=true GITHUB_REPOSITORY=singleton-sd/tenancy-app GITHUB_OUTPUT="${GITHUB_OUTPUT}" \
  python3 -I "$SCRIPT" "$two" 2>&1)"
rc=$?
[ "$rc" = 0 ] && [ "$out" = "api,worker" ] && grep -qx "services=api,worker" "$GITHUB_OUTPUT" \
  && ok "fixture with two services" || bad "fixture two: rc=$rc out=$out"

# shellcheck disable=SC2016 # literal GitHub expression text
python3 -I - "$WF" <<'PY' || { echo "FAIL workflow contract"; fail=1; }
import sys, yaml
wf = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))
on = wf[True]["workflow_call"]  # YAML 1.1 reads "on" as True
inputs = on["inputs"]
assert inputs["services_file"]["default"] == "deploy/services.json", inputs["services_file"]
assert "working_directory" in inputs and "runs_on" in inputs and "dry_run" in inputs, inputs
assert on["outputs"]["app"]["value"] == "${{ jobs.services.outputs.app }}"
assert on["outputs"]["services"]["value"] == "${{ jobs.services.outputs.services }}"
assert wf["permissions"] == {}
assert wf["env"]["NODE_DISABLE_COMPILE_CACHE"] == "1"
assert wf["env"]["DISABLE_V8_COMPILE_CACHE"] == "1"
assert "secrets" not in on
job = wf["jobs"]["services"]
assert job["permissions"] == {"contents": "read"}
assert "inputs.runs_on" in job["runs-on"]
assert "singleton-home-1" in job["runs-on"]
assert "ubuntu-latest" in job["runs-on"]
text = open(sys.argv[1], encoding="utf-8").read()
assert "secrets: inherit" not in text
assert "python3 -I" in text
assert "GITHUB_STEP_SUMMARY" in text
assert "workflow_ref" in text
print("ok   workflow contract")
PY

grep -qF 'uses: ./.github/workflows/deploy-services.yml' "$ROOT/.github/workflows/self-test.yml" \
  && ok "self-test calls the workflow" || bad "self-test must call deploy-services.yml"

exit "$fail"
