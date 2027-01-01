#!/usr/bin/env bash
# Tests for scripts/db-deploy-gate-check.sh (singleton-sd/.github#530).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
S="${ROOT}/scripts/db-deploy-gate-check.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fails=0

ON_MAIN=(
  REPOSITORY=singleton-sd/tenancy-db
  REF=refs/heads/main
  VISIBILITY=private
  RUNS_ON='["self-hosted","linux","arm64","singleton-oracle","tenancy-db"]'
)

run() {
  local name="$1" dir="$TMP/$1"
  shift
  mkdir -p "$dir"
  : >"$dir/out"
  : >"$dir/err"
  : >"$dir/github_output"
  : >"$dir/summary"
  set +e
  env -i PATH="${PATH}" HOME="$dir" LANG=C.UTF-8 TMPDIR="$dir" \
    GITHUB_OUTPUT="$dir/github_output" GITHUB_STEP_SUMMARY="$dir/summary" \
    "$@" bash "$S" >"$dir/out" 2>"$dir/err"
  local code=$?
  set -e
  echo "$code"
}

expect_ok() {
  local name="$1" code_got="$2"
  shift 2
  if [ "$code_got" -ne 0 ]; then
    echo "FAIL ${name}: exited ${code_got}"; sed 's/^/  | /' "$TMP/$name/err" "$TMP/$name/out"; fails=1; return
  fi
  local line
  for line in "$@"; do
    if ! grep -qxF -- "$line" "$TMP/$name/github_output"; then
      echo "FAIL ${name}: output missing '${line}'"; sed 's/^/  > /' "$TMP/$name/github_output"; fails=1; return
    fi
  done
  echo "OK ${name}"
}

expect_skip() {
  local name="$1" needle="$2" code_got="$3"
  if [ "$code_got" -ne 0 ]; then
    echo "FAIL ${name}: exited ${code_got}"; sed 's/^/  | /' "$TMP/$name/err" "$TMP/$name/out"; fails=1; return
  fi
  if ! grep -qxF -- "ready=false" "$TMP/$name/github_output"; then
    echo "FAIL ${name}: ready is not false"; sed 's/^/  > /' "$TMP/$name/github_output"; fails=1; return
  fi
  if grep -q '^runs_on=' "$TMP/$name/github_output"; then
    echo "FAIL ${name}: skip must not set runs_on"; fails=1; return
  fi
  if ! grep -qF -- "$needle" "$TMP/$name/out" "$TMP/$name/err" "$TMP/$name/summary"; then
    echo "FAIL ${name}: no '${needle}'"; sed 's/^/  | /' "$TMP/$name/out" "$TMP/$name/err" "$TMP/$name/summary"; fails=1; return
  fi
  if ! grep -q "^## Deploy skipped" "$TMP/$name/summary"; then
    echo "FAIL ${name}: summary heading missing"; cat "$TMP/$name/summary"; fails=1; return
  fi
  echo "OK ${name}"
}

expect_fail() {
  local name="$1" needle="$2" code_got="$3"
  if [ "$code_got" -eq 0 ]; then
    echo "FAIL ${name}: accepted"; sed 's/^/  | /' "$TMP/$name/out"; fails=1; return
  fi
  if grep -q '^ready=true' "$TMP/$name/github_output"; then
    echo "FAIL ${name}: ready=true on failure"; fails=1; return
  fi
  if ! grep -qF -- "$needle" "$TMP/$name/err" "$TMP/$name/summary"; then
    echo "FAIL ${name}: no '${needle}'"; sed 's/^/  | /' "$TMP/$name/err" "$TMP/$name/summary"; fails=1; return
  fi
  if ! grep -q "^## Deploy failed" "$TMP/$name/summary"; then
    echo "FAIL ${name}: summary heading missing"; cat "$TMP/$name/summary"; fails=1; return
  fi
  echo "OK ${name}"
}

code="$(run empty-off "${ON_MAIN[@]}" RUNS_ON=)"
expect_skip empty-off "Deploy is off: the Actions variable DB_MIGRATE_RUNS_ON is not set" "$code"

code="$(run db-template REPOSITORY=singleton-sd/db-template REF=refs/heads/main VISIBILITY=private RUNS_ON='["self-hosted","db-template"]')"
expect_skip db-template "This is db-template itself" "$code"

code="$(run not-main "${ON_MAIN[@]}" REF=refs/heads/feat)"
expect_skip not-main "Deploy runs only on a push to main (ref is refs/heads/feat)." "$code"

code="$(run public "${ON_MAIN[@]}" VISIBILITY=public)"
expect_fail public "This repo is not private" "$code"

code="$(run visibility-internal "${ON_MAIN[@]}" VISIBILITY=internal)"
expect_fail visibility-internal "This repo is not private" "$code"

code="$(run no-self-hosted "${ON_MAIN[@]}" RUNS_ON='["linux","tenancy-db"]')"
expect_fail no-self-hosted 'includes "self-hosted" and "tenancy-db"' "$code"

code="$(run no-repo-name "${ON_MAIN[@]}" RUNS_ON='["self-hosted","linux"]')"
expect_fail no-repo-name 'includes "self-hosted" and "tenancy-db"' "$code"

code="$(run empty-list "${ON_MAIN[@]}" RUNS_ON='[]')"
expect_fail empty-list 'includes "self-hosted" and "tenancy-db"' "$code"

code="$(run not-json "${ON_MAIN[@]}" RUNS_ON=self-hosted)"
expect_fail not-json 'includes "self-hosted" and "tenancy-db"' "$code"

code="$(run blank-label "${ON_MAIN[@]}" RUNS_ON='["self-hosted","","tenancy-db"]')"
expect_fail blank-label 'includes "self-hosted" and "tenancy-db"' "$code"

code="$(run ready "${ON_MAIN[@]}")"
expect_ok ready "$code" "ready=true" 'runs_on=["self-hosted","linux","arm64","singleton-oracle","tenancy-db"]'

code="$(run mixed-case-repo REPOSITORY=singleton-sd/Tenancy-DB REF=refs/heads/main VISIBILITY=private RUNS_ON='["self-hosted","tenancy-db"]')"
expect_ok mixed-case-repo "$code" "ready=true" 'runs_on=["self-hosted","tenancy-db"]'

mkdir -p "$TMP/nopy/bin"
ln -s "$(command -v bash)" "$TMP/nopy/bin/bash"
ln -s "$(command -v tr)" "$TMP/nopy/bin/tr"
code="$(run no-python PATH="$TMP/nopy/bin" "${ON_MAIN[@]}")"
expect_fail no-python "python3 is missing on this runner" "$code"

if python3 -I - "${ROOT}/.github/workflows/db-deploy-gate.yml" "${ROOT}/.github/actionlint.yaml" <<'PY'
import sys, yaml
wf = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))
actionlint = yaml.safe_load(open(sys.argv[2], encoding="utf-8"))
ignore = (actionlint.get("paths") or {}).get(".github/workflows/db-deploy-gate.yml", {}).get("ignore") or []
assert 'property "workflow_repository" is not defined' in ignore
assert 'property "workflow_sha" is not defined' in ignore
on = wf.get("on") or wf.get(True)
call = on["workflow_call"]
inputs = call["inputs"]
outputs = call["outputs"]
assert wf["permissions"] == {}
assert wf["env"]["NODE_DISABLE_COMPILE_CACHE"] == "1"
assert wf["env"]["DISABLE_V8_COMPILE_CACHE"] == "1"
assert "secrets" not in call
assert inputs["migrate_runs_on"]["default"] == ""
assert inputs["ci_workflow"]["default"] == "ci.yml"
assert inputs["runs_on"]["default"] == ""
assert inputs["dry_run"]["type"] == "boolean"
assert set(outputs) == {"ready", "runs_on", "passed"}
assert outputs["ready"]["value"] == "${{ jobs.check.outputs.ready }}"
assert outputs["runs_on"]["value"] == "${{ jobs.check.outputs.runs_on }}"
assert outputs["passed"]["value"] == "${{ jobs.ci.outputs.passed }}"
check, ci = wf["jobs"]["check"], wf["jobs"]["ci"]
assert check["permissions"] == {}
assert check["timeout-minutes"] == 5
assert ci["name"] == "ci passed"
assert ci["permissions"] == {"actions": "read", "contents": "read"}
assert ci["timeout-minutes"] == 100
assert "if" in ci
raw = open(sys.argv[1], encoding="utf-8").read()
assert "job.workflow_repository" in raw
assert "db-deploy-gate-check.sh" in raw
assert "db-deploy-gate-wait.sh" in raw
assert "github.token" in raw
assert "secrets: inherit" not in raw
assert "github.repository" not in raw.split("repository:")[1].splitlines()[0]
sys.exit(0)
PY
then echo "OK workflow contract"; else echo "FAIL workflow contract"; fails=1; fi

exit "${fails}"
