#!/usr/bin/env bash
# Validate app-verify.yml script-name and path inputs before they are used.
# Inputs arrive through env: never interpolate workflow inputs into run:.
set -euo pipefail

fail() {
  echo "::error::$1" >&2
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

echo "OK app-verify inputs"
