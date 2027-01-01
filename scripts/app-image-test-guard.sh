#!/usr/bin/env bash
# Validate app-image-test.yml inputs before the caller's script or token
# (.github#528). Inputs arrive through env:; never interpolate workflow
# inputs into run:.
#   WORKING_DIRECTORY, SCRIPT
# Fails if script or working_directory leaves the checkout (.., absolute).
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

check_relative_path working_directory "${WORKING_DIRECTORY:-.}"
check_workspace_path working_directory "${WORKING_DIRECTORY:-.}"
check_relative_path script "${SCRIPT:-test/image.test.sh}"
base="${GITHUB_WORKSPACE:-$PWD}/${WORKING_DIRECTORY:-.}"
check_workspace_path script "${SCRIPT:-test/image.test.sh}" "$base"
if [ ! -f "${base%/}/${SCRIPT:-test/image.test.sh}" ]; then
  fail "script '${SCRIPT:-test/image.test.sh}' not found under working_directory."
fi
