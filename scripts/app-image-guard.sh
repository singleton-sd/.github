#!/usr/bin/env bash
# Validate app-image.yml inputs before any build or token (FR-IMG-01, IMG-01).
# Inputs arrive through env:; never interpolate workflow inputs into run:.
#   GITHUB_REF, DRY_RUN, WORKING_DIRECTORY, DOCKERFILE, CONTEXT, IMAGE_NAME
# Prints image=<name> for GITHUB_OUTPUT (lower-case repo name by default).
set -euo pipefail

# shellcheck source=scripts/workspace-path.sh
source "$(dirname "${BASH_SOURCE[0]}")/workspace-path.sh"

fail() {
  # Workflow command data: encode %, CR and LF so an input quoted in the
  # message cannot end it or start another command (.github#197).
  local msg="${1//'%'/%25}"
  msg="${msg//$'\r'/%0D}"
  msg="${msg//$'\n'/%0A}"
  echo "::error::${msg}" >&2
  exit 1
}

if [ "${DRY_RUN:-false}" != "true" ] && [ "${GITHUB_REF:-}" != "refs/heads/main" ]; then
  fail "app-image only pushes from main (ref is ${GITHUB_REF:-(empty)}). Use dry_run: true to build without pushing."
fi

check_workspace_path working_directory "${WORKING_DIRECTORY:-.}"
check_relative_path dockerfile "${DOCKERFILE:-}"
check_relative_path context "${CONTEXT:-}"
base="${GITHUB_WORKSPACE:-$PWD}/${WORKING_DIRECTORY:-.}"
check_workspace_path dockerfile "${DOCKERFILE}" "$base"
check_workspace_path context "${CONTEXT}" "$base"
if [ ! -f "${base%/}/${DOCKERFILE}" ]; then
  fail "dockerfile '${DOCKERFILE}' not found under working_directory."
fi

name="${IMAGE_NAME:-}"
if [ -z "$name" ]; then
  repo="${GITHUB_REPOSITORY:-}"
  name="$(printf '%s' "${repo#*/}" | tr '[:upper:]' '[:lower:]')"
fi
if [[ ! "$name" =~ ^[a-z0-9][a-z0-9._-]{0,127}$ ]]; then
  fail "image_name '${name}' must match ^[a-z0-9][a-z0-9._-]*\$ (one GHCR path segment)."
fi
echo "image=${name}"
