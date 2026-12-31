#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/pages-build-app-guard.sh"
cd "$ROOT"

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

BASE=(WORKING_DIRECTORY=tests/fixtures/pages-app DIST_PATH=dist BUILD_SCRIPT=build
  E2E_SCRIPT=test:e2e PLAYWRIGHT_BROWSERS=chromium ARTIFACT_NAME=pages-dist
  KEY_PREFIXES=PUBLIC_ GITHUB_WORKSPACE="$ROOT")

run_ok() {
  env "${BASE[@]}" "$@" bash "$SCRIPT" >/dev/null || fail "expected success: $*"
}

run_fail() {
  local want="$1"; shift
  local out code
  set +e
  out="$(env "${BASE[@]}" "$@" bash "$SCRIPT" 2>&1)"
  code=$?
  set -e
  [ "$code" -ne 0 ] || fail "expected failure: $*"
  case "$out" in
    *"$want"*) ;;
    *) fail "expected '$want' in: $out" ;;
  esac
}

run_ok
run_ok E2E_SCRIPT= PLAYWRIGHT_BROWSERS=
run_ok PLAYWRIGHT_BROWSERS="chromium webkit"
run_ok KEY_PREFIXES="PUBLIC_, NEXT_PUBLIC_"
run_ok WORKING_DIRECTORY=. DIST_PATH=tests/fixtures/pages-app/dist

run_fail "dist_path must be a subdirectory" DIST_PATH=.
run_fail "dist_path must be a subdirectory" DIST_PATH=./
run_fail "must be a path relative" DIST_PATH=/tmp
run_fail "resolves outside" DIST_PATH=../../../../..
run_fail "resolves outside" WORKING_DIRECTORY=..
run_fail "Invalid build_script" BUILD_SCRIPT='build; id'
run_fail "build_script is empty" BUILD_SCRIPT=
run_fail "Invalid e2e_script" E2E_SCRIPT='e2e && id'
run_fail "Invalid playwright_browsers" PLAYWRIGHT_BROWSERS='chromium --with-deps'
run_fail "Invalid artifact_name" ARTIFACT_NAME='a/b'
run_fail "is not allowed" KEY_PREFIXES='PUBLIC_,GHA_'
run_fail "is not allowed" KEY_PREFIXES='public_'
run_fail "is empty" KEY_PREFIXES=
run_fail "has no prefix" KEY_PREFIXES=' '
run_fail "has no prefix" KEY_PREFIXES=' , '
run_fail "is not allowed" KEY_PREFIXES=$'PUBLIC_\nGHA_'
run_fail "is not allowed" KEY_PREFIXES=$'PUBLIC_\nA'
run_ok KEY_PREFIXES=$'PUBLIC_\nNEXT_PUBLIC_'
# A CR or % in a rejected entry is escaped: no second workflow command.
run_fail "entry 'A%0D::stop-commands::x%25' is not allowed" KEY_PREFIXES=$'A\r::stop-commands::x%'
run_fail "must be a path relative" WORKING_DIRECTORY="$ROOT/tests/fixtures/pages-app"

# The e2e report (.github#512): off by default, both inputs or neither.
run_ok E2E_REPORT_NAME= E2E_REPORT_PATHS=
run_ok E2E_REPORT_NAME=e2e-report E2E_REPORT_PATHS=playwright-report
run_ok E2E_REPORT_NAME=e2e-report E2E_REPORT_PATHS=$'playwright-report  ./test-results\nout/shots\n'
run_fail "needs e2e_report_paths" E2E_REPORT_NAME=e2e-report
run_fail "needs e2e_report_paths" E2E_REPORT_NAME=e2e-report E2E_REPORT_PATHS=$' \n '
run_fail "needs e2e_report_name" E2E_REPORT_PATHS=playwright-report
run_fail "needs an e2e_script" E2E_REPORT_NAME=e2e-report E2E_REPORT_PATHS=playwright-report E2E_SCRIPT=
run_fail "must not be the same as artifact_name" E2E_REPORT_NAME=pages-dist E2E_REPORT_PATHS=playwright-report
run_fail "Invalid e2e_report_name" E2E_REPORT_NAME='a/b' E2E_REPORT_PATHS=playwright-report
run_fail "must be a path relative" E2E_REPORT_NAME=e2e-report E2E_REPORT_PATHS=/tmp
run_fail "resolves outside" E2E_REPORT_NAME=e2e-report E2E_REPORT_PATHS=../../../..
# Every entry is checked, not only the first.
run_fail "resolves outside" E2E_REPORT_NAME=e2e-report E2E_REPORT_PATHS='playwright-report ../../../..'
run_fail "must be a folder inside working_directory" E2E_REPORT_NAME=e2e-report E2E_REPORT_PATHS=.
run_fail "must be a folder inside working_directory" E2E_REPORT_NAME=e2e-report E2E_REPORT_PATHS=a/..
run_fail "must be a folder inside working_directory" E2E_REPORT_NAME=e2e-report E2E_REPORT_PATHS=../pages-astro
run_fail "hidden folder" E2E_REPORT_NAME=e2e-report E2E_REPORT_PATHS=.playwright/report
run_fail "hidden folder" E2E_REPORT_NAME=e2e-report E2E_REPORT_PATHS=out/.report
run_fail "may only contain" E2E_REPORT_NAME=e2e-report E2E_REPORT_PATHS='report;id'

echo "pages-build-app-guard tests passed"
