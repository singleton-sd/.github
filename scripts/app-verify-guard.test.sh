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

echo "OK app-verify-guard"
