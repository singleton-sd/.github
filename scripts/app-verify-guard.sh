#!/usr/bin/env bash
# Validate app-verify.yml script-name and path inputs before they are used.
# Inputs arrive through env: never interpolate workflow inputs into run:.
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

SCRIPT_NAME='^[A-Za-z0-9:_-]+$'
REL_PATH='^[A-Za-z0-9._/-]+$'

check_script() {
  local name="$1"
  local value="$2"
  if [ -z "$value" ]; then
    fail "${name} is empty."
  fi
  if [[ ! "$value" =~ $SCRIPT_NAME ]]; then
    fail "Invalid ${name} '${value}'. Expected ${SCRIPT_NAME}."
  fi
}

check_path() {
  local name="$1"
  local value="$2"
  if [ -z "$value" ]; then
    fail "${name} is empty."
  fi
  case "$value" in
    *..*) fail "${name} must not contain '..'." ;;
  esac
  if [[ ! "$value" =~ $REL_PATH ]]; then
    fail "Invalid ${name} '${value}'."
  fi
}

check_path working_directory "${WORKING_DIRECTORY:-.}"
check_script typecheck_script "${TYPECHECK_SCRIPT:-}"
check_script lint_script "${LINT_SCRIPT:-}"
check_script format_script "${FORMAT_SCRIPT:-}"
check_script build_script "${BUILD_SCRIPT:-}"
check_script test_script "${TEST_SCRIPT:-}"
check_path dockerfile "${DOCKERFILE:-Dockerfile}"
check_path context "${CONTEXT:-.}"

# Paths must stay inside the workspace (#30): no absolute paths such as
# / or /tmp, and nothing that resolves outside through a symlink. dockerfile
# and context are joined to working_directory the way app-verify.yml uses them.
wd="${WORKING_DIRECTORY:-.}"
check_workspace_path working_directory "$wd"
check_relative_path dockerfile "${DOCKERFILE:-Dockerfile}"
check_workspace_path dockerfile "${wd%/}/${DOCKERFILE:-Dockerfile}"
check_relative_path context "${CONTEXT:-.}"
check_workspace_path context "${wd%/}/${CONTEXT:-.}"

# .github#457: the check runs only with image_smoke. Without it, fail instead
# of leaving out a check the caller asked for.
fail_text="${IMAGE_SMOKE_FAIL_TEXT:-}"
fail_code="${IMAGE_SMOKE_FAIL_CODE:-1}"
if [ -n "$fail_text" ] && [ "${IMAGE_SMOKE:-false}" != true ]; then
  fail "image_smoke_fail_text needs image_smoke: true."
fi
if [[ "$fail_text" == *$'\n'* ]]; then
  fail "image_smoke_fail_text must be one line."
fi
if [[ "$fail_text" =~ ^[[:space:]]+$ ]]; then
  fail "image_smoke_fail_text is only spaces, which almost any output contains."
fi
if [ -z "$fail_text" ] && [ "$fail_code" != 1 ]; then
  fail "image_smoke_fail_code needs image_smoke_fail_text."
fi
if [[ ! "$fail_code" =~ ^[1-9][0-9]{0,2}$ ]] || [ "$fail_code" -gt 255 ]; then
  fail "Invalid image_smoke_fail_code '${fail_code}'. Expected 1 to 255."
fi

echo "OK app-verify inputs"
