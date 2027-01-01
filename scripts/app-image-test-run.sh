#!/usr/bin/env bash
# Run the caller's image test script after the path guard (.github#528).
# IMAGE_TEST_REQUIRED=1 so a skipped check in the script fails.
# Inputs arrive through env:; never interpolate workflow inputs into run:.
#   WORKING_DIRECTORY, SCRIPT, GITHUB_WORKSPACE
set -euo pipefail

fail() {
  # Workflow command data: encode %, CR and LF so an input quoted in the
  # message cannot end it or start another command (.github#197).
  local msg="${1//'%'/%25}"
  msg="${msg//$'\r'/%0D}"
  msg="${msg//$'\n'/%0A}"
  echo "::error::${msg}" >&2
  exit 1
}

bash "$(dirname "${BASH_SOURCE[0]}")/app-image-test-guard.sh"

IMAGE_TEST_REQUIRED=1
export IMAGE_TEST_REQUIRED

base="${WORKING_DIRECTORY:-.}"
base="${base%/}"
script="${SCRIPT:-test/image.test.sh}"
root="${GITHUB_WORKSPACE:-$PWD}"
cd "${root}/${base}"
set +e
bash "${script}"
code=$?
set -e
if [ "${code}" -ne 0 ]; then
  fail "image test script '${script}' failed."
fi
