#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/app-verify-guard.sh"

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

run_ok() {
  env "$@" bash "$SCRIPT" >/dev/null || fail "expected success: $*"
}

run_fail() {
  local out
  set +e
  out="$(env "$@" bash "$SCRIPT" 2>&1)"
  local code=$?
  set -e
  if [ "$code" -eq 0 ]; then
    fail "expected failure: $*"
  fi
  printf '%s\n' "$out"
}

run_ok \
  WORKING_DIRECTORY=. \
  TYPECHECK_SCRIPT=typecheck \
  LINT_SCRIPT=lint \
  FORMAT_SCRIPT=format:check \
  BUILD_SCRIPT=build \
  TEST_SCRIPT=test \
  DOCKERFILE=Dockerfile \
  CONTEXT=.

run_fail \
  WORKING_DIRECTORY=. \
  TYPECHECK_SCRIPT='typecheck; rm -rf /' \
  LINT_SCRIPT=lint \
  FORMAT_SCRIPT=format:check \
  BUILD_SCRIPT=build \
  TEST_SCRIPT=test \
  DOCKERFILE=Dockerfile \
  CONTEXT=. | grep -F "Invalid typecheck_script" >/dev/null \
  || fail "bad typecheck_script did not mention Invalid typecheck_script"

run_fail \
  WORKING_DIRECTORY='../other' \
  TYPECHECK_SCRIPT=typecheck \
  LINT_SCRIPT=lint \
  FORMAT_SCRIPT=format:check \
  BUILD_SCRIPT=build \
  TEST_SCRIPT=test \
  DOCKERFILE=Dockerfile \
  CONTEXT=. | grep -F "must not contain '..'" >/dev/null \
  || fail "parent working_directory did not fail closed"

run_fail \
  WORKING_DIRECTORY=. \
  TYPECHECK_SCRIPT=typecheck \
  LINT_SCRIPT=lint \
  FORMAT_SCRIPT=format:check \
  BUILD_SCRIPT=build \
  TEST_SCRIPT=test \
  DOCKERFILE='Dockerfile\nINJECTED' \
  CONTEXT=. | grep -F "Invalid dockerfile" >/dev/null \
  || fail "newline dockerfile did not fail closed"

# Workspace confinement (#30). The guard resolves paths from the
# workspace, so run these from a temporary one with a symlink pointing out.
WS="$(mktemp -d)"
OUTSIDE="$(mktemp -d)"
trap 'rm -rf "$WS" "$OUTSIDE"' EXIT
ln -s "$OUTSIDE" "$WS/link-out"
cd "$WS"

run_ok \
  GITHUB_WORKSPACE="$WS" \
  WORKING_DIRECTORY=apps/api \
  TYPECHECK_SCRIPT=typecheck \
  LINT_SCRIPT=lint \
  FORMAT_SCRIPT=format:check \
  BUILD_SCRIPT=build \
  TEST_SCRIPT=test \
  DOCKERFILE=docker/Dockerfile \
  CONTEXT=.

run_fail \
  GITHUB_WORKSPACE="$WS" \
  WORKING_DIRECTORY=/ \
  TYPECHECK_SCRIPT=typecheck \
  LINT_SCRIPT=lint \
  FORMAT_SCRIPT=format:check \
  BUILD_SCRIPT=build \
  TEST_SCRIPT=test \
  DOCKERFILE=Dockerfile \
  CONTEXT=. | grep -F "outside the workspace" >/dev/null \
  || fail "WORKING_DIRECTORY=/ did not fail closed (#30)"

run_fail \
  GITHUB_WORKSPACE="$WS" \
  WORKING_DIRECTORY=/tmp \
  TYPECHECK_SCRIPT=typecheck \
  LINT_SCRIPT=lint \
  FORMAT_SCRIPT=format:check \
  BUILD_SCRIPT=build \
  TEST_SCRIPT=test \
  DOCKERFILE=Dockerfile \
  CONTEXT=. | grep -F "outside the workspace" >/dev/null \
  || fail "WORKING_DIRECTORY=/tmp did not fail closed (#30)"

run_fail \
  GITHUB_WORKSPACE="$WS" \
  WORKING_DIRECTORY=. \
  TYPECHECK_SCRIPT=typecheck \
  LINT_SCRIPT=lint \
  FORMAT_SCRIPT=format:check \
  BUILD_SCRIPT=build \
  TEST_SCRIPT=test \
  DOCKERFILE=/etc/passwd \
  CONTEXT=. | grep -F "absolute path" >/dev/null \
  || fail "DOCKERFILE=/etc/passwd did not fail closed (#30)"

run_fail \
  GITHUB_WORKSPACE="$WS" \
  WORKING_DIRECTORY=. \
  TYPECHECK_SCRIPT=typecheck \
  LINT_SCRIPT=lint \
  FORMAT_SCRIPT=format:check \
  BUILD_SCRIPT=build \
  TEST_SCRIPT=test \
  DOCKERFILE=Dockerfile \
  CONTEXT=/ | grep -F "absolute path" >/dev/null \
  || fail "CONTEXT=/ did not fail closed (#30)"

run_fail \
  GITHUB_WORKSPACE="$WS" \
  WORKING_DIRECTORY=. \
  TYPECHECK_SCRIPT=typecheck \
  LINT_SCRIPT=lint \
  FORMAT_SCRIPT=format:check \
  BUILD_SCRIPT=build \
  TEST_SCRIPT=test \
  DOCKERFILE=Dockerfile \
  CONTEXT=link-out | grep -F "outside the workspace" >/dev/null \
  || fail "CONTEXT=link-out did not fail closed (#30)"

# image_smoke_fail_text and image_smoke_fail_code (.github#457).
image_guard() {
  env GITHUB_WORKSPACE="$WS" WORKING_DIRECTORY=. TYPECHECK_SCRIPT=typecheck LINT_SCRIPT=lint \
    FORMAT_SCRIPT=format:check BUILD_SCRIPT=build TEST_SCRIPT=test DOCKERFILE=Dockerfile CONTEXT=. \
    IMAGE_SMOKE="$1" IMAGE_SMOKE_FAIL_TEXT="$2" IMAGE_SMOKE_FAIL_CODE="$3" \
    bash "$ROOT/scripts/app-verify-guard.sh" 2>&1
}
while IFS='|' read -r smoke text code; do
  image_guard "$smoke" "$text" "$code" >/dev/null || fail "rejected image_smoke=$smoke text=$text code=$code"
done <<'CASES'
false||1
true||1
true|X must be set|1
true|$(id) `id` ; "|255
CASES
while IFS='|' read -r smoke text code want; do
  if out="$(image_guard "$smoke" "$text" "$code")"; then fail "accepted image_smoke=$smoke text=$text code=$code"; fi
  grep -F "$want" <<<"$out" >/dev/null || fail "image_smoke=$smoke text=$text code=$code: $out"
done <<'CASES'
false|X must be set|1|needs image_smoke: true
true||3|needs image_smoke_fail_text
true|X|0|Expected 1 to 255
true|X|256|Expected 1 to 255
true|X|1.5|Expected 1 to 255
true|X|-1|Expected 1 to 255
CASES
if out="$(image_guard true $'X must be set\n' 1)"; then fail "accepted a text of two lines"; fi
grep -F "must be one line" <<<"$out" >/dev/null || fail "two lines: $out"
for blank in ' ' $' \t '; do
  if out="$(image_guard true "$blank" 1)"; then fail "accepted a blank text"; fi
  grep -F "is only spaces" <<<"$out" >/dev/null || fail "blank text: $out"
done

echo "OK app-verify-guard"
