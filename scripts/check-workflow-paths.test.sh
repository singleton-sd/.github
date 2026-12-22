#!/usr/bin/env bash
# Static regression for working_directory path joins in reusable workflows.
# Nested example: working_directory=apps/site dist_path=out -> apps/site/out
# Needles are literal GitHub expressions, not expansions.
# shellcheck disable=SC2016
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUILD="$ROOT/.github/workflows/pages-build.yml"
BUILD_APP_CONFIG="$ROOT/.github/workflows/pages-build-app-config.yml"
DEPLOY="$ROOT/.github/workflows/pages-deploy.yml"
APP_VERIFY="$ROOT/.github/workflows/app-verify.yml"
JOINED='${{ inputs.working_directory }}/${{ inputs.dist_path }}'
PKG='${{ inputs.working_directory }}/package.json'
LOCK='${{ inputs.working_directory }}/pnpm-lock.yaml'
WORKDIR='working-directory: ${{ inputs.working_directory }}'

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

need() {
  local file="$1" needle="$2" label="$3"
  grep -F -q -- "$needle" "$file" || fail "$label: missing $needle in ${file#"$ROOT"/}"
}

count_need() {
  local file="$1" needle="$2" want="$3" label="$4"
  local got
  got="$(grep -F -c -- "$needle" "$file" || true)"
  if [ "$got" -lt "$want" ]; then
    fail "$label: expected at least ${want} occurrence(s) of ${needle} in ${file#"$ROOT"/}, got ${got}"
  fi
}

count_eq() {
  local file="$1" needle="$2" want="$3" label="$4"
  local got
  got="$(grep -F -c -- "$needle" "$file" || true)"
  if [ "$got" -ne "$want" ]; then
    fail "$label: expected ${want} occurrence(s) of ${needle} in ${file#"$ROOT"/}, got ${got}"
  fi
}

need "$BUILD" "$WORKDIR" "pages-build run working-directory"
need "$BUILD" "$PKG" "pages-build pnpm package_json_file (nested package with no root package.json)"
need "$BUILD" "$LOCK" "pages-build pnpm cache-dependency-path"
need "$BUILD" "$JOINED" "pages-build artifact path"

need "$DEPLOY" "path: ${JOINED}" "pages-deploy download path"
need "$DEPLOY" "DIST_PATH: ${JOINED}" "pages-deploy .nojekyll DIST_PATH"
need "$DEPLOY" "folder: ${JOINED}" "pages-deploy production folder"
count_need "$DEPLOY" "source-dir: ${JOINED}" 2 "pages-deploy preview source-dir (deploy + retry)"

# Default working_directory remains "." so JOINED is ./dist at the root.
need "$BUILD" 'default: "."' "pages-build working_directory default"
need "$BUILD_APP_CONFIG" "$WORKDIR" "pages-build-app-config run working-directory"
need "$BUILD_APP_CONFIG" "$PKG" "pages-build-app-config pnpm package_json_file"
need "$BUILD_APP_CONFIG" "$LOCK" "pages-build-app-config pnpm cache-dependency-path"
need "$BUILD_APP_CONFIG" "$JOINED" "pages-build-app-config artifact path"
need "$BUILD_APP_CONFIG" 'default: "."' "pages-build-app-config working_directory default"
need "$DEPLOY" 'default: "."' "pages-deploy working_directory default"

need "$APP_VERIFY" 'description: App package directory relative to the repository root' "app-verify working_directory input"
if ! grep -A3 -F '      working_directory:' "$APP_VERIFY" | grep -F 'default: "."' >/dev/null; then
  fail "app-verify working_directory default is not ."
fi
count_eq "$APP_VERIFY" 'WORKING_DIRECTORY: ${{ inputs.working_directory }}' 40 "app-verify WORKING_DIRECTORY env uses (36, plus the .template-version check in each job, #60)"
count_eq "$APP_VERIFY" 'working_directory: ${{ inputs.working_directory }}' 4 "app-verify setup-pnpm-node working_directory (one per job)"

echo "check-workflow-paths: nested and default working_directory joins are present"
