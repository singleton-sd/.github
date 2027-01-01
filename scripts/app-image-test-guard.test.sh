#!/usr/bin/env bash
# Tests for scripts/app-image-test-guard.sh and app-image-test-run.sh
# (.github#528): path confinement, missing script names the script, and the
# fail fixture exits 1.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
GUARD="$ROOT/scripts/app-image-test-guard.sh"
RUN="$ROOT/scripts/app-image-test-run.sh"
WS="$(mktemp -d)"
trap 'rm -rf "$WS"' EXIT
mkdir -p "$WS/app/test" "$WS/outside-target"
printf '#!/usr/bin/env bash\necho OK\n' > "$WS/app/test/image.test.sh"
ln -s "$WS/outside-target" "$WS/app/escape"

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

base_env=(GITHUB_WORKSPACE="$WS" WORKING_DIRECTORY=app SCRIPT=test/image.test.sh)

expect_fail() {
  local script="$1"
  local needle="$2"
  shift 2
  local out code
  set +e
  out="$(env "${base_env[@]}" "$@" bash "$script" 2>&1)"
  code=$?
  set -e
  if [ "$code" -eq 0 ]; then
    fail "expected failure: $*"
  fi
  case "$out" in
    *"$needle"*) echo "OK refused: $needle" ;;
    *) fail "expected '$needle' in: $out" ;;
  esac
}

env "${base_env[@]}" bash "$GUARD" || fail "expected success with defaults"
echo "OK default relative script inside working_directory"

expect_fail "$GUARD" "not an absolute path" WORKING_DIRECTORY=/tmp
expect_fail "$GUARD" "not an absolute path" SCRIPT=/etc/passwd
expect_fail "$GUARD" "resolves outside the workspace" WORKING_DIRECTORY=../x
expect_fail "$GUARD" "resolves outside the workspace" SCRIPT=../secret.sh
expect_fail "$GUARD" "resolves outside the workspace" SCRIPT=escape/x.sh
expect_fail "$GUARD" "script 'missing.sh' not found under working_directory" SCRIPT=missing.sh
echo "OK guard refuses .., absolute paths and a missing script, and names the script"

# Criterion 2: the fail fixture exits 1, and the run wrapper names the script.
FAIL_DIR="$ROOT/tests/fixtures/app-image-test-fail"
set +e
out="$(env GITHUB_WORKSPACE="$FAIL_DIR" WORKING_DIRECTORY=. SCRIPT=test/image.test.sh bash "$FAIL_DIR/test/image.test.sh" 2>&1)"
code=$?
set -e
if [ "$code" -eq 0 ]; then
  fail "fail fixture unexpectedly passed"
fi
echo "OK fail fixture exits $code"

set +e
out="$(env GITHUB_WORKSPACE="$FAIL_DIR" WORKING_DIRECTORY=. SCRIPT=test/image.test.sh bash "$RUN" 2>&1)"
code=$?
set -e
if [ "$code" -eq 0 ]; then
  fail "run of fail fixture unexpectedly passed"
fi
case "$out" in
  *"image test script 'test/image.test.sh' failed."*) echo "OK run names the script on exit 1" ;;
  *) fail "expected the script name in: $out" ;;
esac

# Passing fixture succeeds only with IMAGE_TEST_REQUIRED=1 (the runner sets it).
PASS_DIR="$ROOT/tests/fixtures/app-image-test"
env GITHUB_WORKSPACE="$PASS_DIR" WORKING_DIRECTORY=. SCRIPT=test/image.test.sh \
  bash "$RUN" || fail "passing fixture via run.sh"
echo "OK passing fixture via run.sh"

set +e
out="$(env -u IMAGE_TEST_REQUIRED bash "$PASS_DIR/test/image.test.sh" 2>&1)"
code=$?
set -e
if [ "$code" -eq 0 ]; then
  fail "passing fixture without IMAGE_TEST_REQUIRED unexpectedly passed"
fi
case "$out" in
  *IMAGE_TEST_REQUIRED*) echo "OK passing fixture refuses a skipped check" ;;
  *) fail "expected IMAGE_TEST_REQUIRED in: $out" ;;
esac

echo "app-image-test-guard tests passed"
