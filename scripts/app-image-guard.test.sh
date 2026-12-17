#!/usr/bin/env bash
# Tests for scripts/app-image-guard.sh (IMG-01 AC3, path confinement).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/app-image-guard.sh"
WS="$(mktemp -d)"
trap 'rm -rf "$WS"' EXIT
mkdir -p "$WS/app" "$WS/outside-target"
printf 'FROM scratch\n' > "$WS/app/Dockerfile"
ln -s "$WS/outside-target" "$WS/app/escape"

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

base_env=(GITHUB_WORKSPACE="$WS" GITHUB_REPOSITORY=singleton-sd/Tenancy-App WORKING_DIRECTORY=app DOCKERFILE=Dockerfile CONTEXT=.)

run_ok() {
  env "${base_env[@]}" "$@" bash "$SCRIPT" || fail "expected success: $*"
}

expect_fail() {
  local needle="$1"
  shift
  local out code
  set +e
  out="$(env "${base_env[@]}" "$@" bash "$SCRIPT" 2>&1)"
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

out="$(run_ok GITHUB_REF=refs/heads/main DRY_RUN=false)"
[ "$out" = "image=tenancy-app" ] || fail "default image name: $out"
out="$(run_ok GITHUB_REF=refs/pull/7/merge DRY_RUN=true IMAGE_NAME=flags-worker)"
[ "$out" = "image=flags-worker" ] || fail "image_name override: $out"

expect_fail "ref is refs/pull/7/merge" GITHUB_REF=refs/pull/7/merge DRY_RUN=false
expect_fail "ref is refs/heads/feature/x" GITHUB_REF=refs/heads/feature/x DRY_RUN=false
expect_fail "resolves outside the workspace" GITHUB_REF=refs/heads/main WORKING_DIRECTORY=../x
expect_fail "resolves outside the workspace" GITHUB_REF=refs/heads/main CONTEXT=escape
expect_fail "not an absolute path" GITHUB_REF=refs/heads/main DOCKERFILE=/etc/passwd
expect_fail "not found under working_directory" GITHUB_REF=refs/heads/main DOCKERFILE=Missing.Dockerfile
expect_fail "image_name 'Bad/Name'" GITHUB_REF=refs/heads/main IMAGE_NAME=Bad/Name
echo "app-image-guard tests passed"
