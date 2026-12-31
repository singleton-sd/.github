#!/usr/bin/env bash
# Validate pages-build-app.yml inputs before they are used.
# Inputs arrive through env: never interpolate workflow inputs into run:.
set -euo pipefail

# shellcheck source=scripts/workspace-path.sh
source "$(dirname "${BASH_SOURCE[0]}")/workspace-path.sh"

fail() {
  # Escape inputs quoted in the message for the workflow command (%, CR, LF).
  local msg="${1//%/%25}"
  msg="${msg//$'\r'/%0D}"
  msg="${msg//$'\n'/%0A}"
  echo "::error::${msg}" >&2
  exit 1
}

SCRIPT_NAME='^[A-Za-z0-9:_-]+$'
ARTIFACT='^[A-Za-z0-9._-]+$'
BROWSERS='^(chromium|firefox|webkit)( (chromium|firefox|webkit))*$'
# Only keys meant for the browser bundle: PUBLIC_ or <X>_PUBLIC_.
PUBLIC_NAME_RE='^([A-Z][A-Z0-9_]*_)?PUBLIC_$'

check_script() {
  local name="$1" value="$2" optional="${3:-}"
  if [ -z "$value" ]; then
    [ -n "$optional" ] && return 0
    fail "${name} is empty."
  fi
  if [[ ! "$value" =~ $SCRIPT_NAME ]]; then
    fail "Invalid ${name} '${value}'. Expected ${SCRIPT_NAME}."
  fi
}

wd="${WORKING_DIRECTORY:-.}"
dist="${DIST_PATH:-dist}"
# Relative only: the dist check and upload join it to the workspace.
check_relative_path working_directory "$wd"
check_workspace_path working_directory "$wd"
check_relative_path dist_path "$dist"
check_workspace_path dist_path "${wd%/}/${dist}"
if [ "$(python3 -I -c 'import os,sys; print(os.path.normpath(sys.argv[1]))' "$dist")" = "." ]; then
  fail "dist_path must be a subdirectory of working_directory, not the directory itself."
fi

check_script build_script "${BUILD_SCRIPT:-}"
check_script e2e_script "${E2E_SCRIPT:-}" optional

browsers="${PLAYWRIGHT_BROWSERS:-}"
if [ -n "$browsers" ] && [[ ! "$browsers" =~ $BROWSERS ]]; then
  fail "Invalid playwright_browsers '${browsers}'. Expected a space-separated list of chromium, firefox, webkit, or empty."
fi

artifact="${ARTIFACT_NAME:-}"
if [ -z "$artifact" ] || [[ ! "$artifact" =~ $ARTIFACT ]]; then
  fail "Invalid artifact_name '${artifact}'. Expected ${ARTIFACT}."
fi

# The e2e report artifact (.github#512): both inputs or neither.
report="${E2E_REPORT_NAME:-}"
report_paths=()
IFS=$' \t\n' read -r -d '' -a report_paths <<< "${E2E_REPORT_PATHS:-}" || true
if [ -n "$report" ]; then
  if [[ ! "$report" =~ $ARTIFACT ]]; then
    fail "Invalid e2e_report_name '${report}'. Expected ${ARTIFACT}."
  fi
  [ "$report" != "$artifact" ] || fail "e2e_report_name must not be the same as artifact_name ('${artifact}')."
  [ -n "${E2E_SCRIPT:-}" ] || fail "e2e_report_name needs an e2e_script."
  [ "${#report_paths[@]}" -gt 0 ] || fail "e2e_report_name needs e2e_report_paths."
  for path in "${report_paths[@]}"; do
    check_relative_path e2e_report_paths "$path"
    check_workspace_path e2e_report_paths "${wd%/}/${path}"
    normal="$(python3 -I -c 'import os,sys; print(os.path.normpath(sys.argv[1]))' "$path")"
    case "$normal" in
      . | .. | ../*) fail "e2e_report_paths entry '${path}' must be a folder inside working_directory." ;;
      # The upload leaves hidden folders out, so it would keep nothing.
      .* | */.*) fail "e2e_report_paths entry '${path}' is or goes through a hidden folder." ;;
    esac
  done
elif [ "${#report_paths[@]}" -gt 0 ]; then
  fail "e2e_report_paths needs e2e_report_name."
fi

prefixes="${KEY_PREFIXES:-}"
[ -n "$prefixes" ] || fail "app_config_key_prefixes is empty."
# app-config-list.sh reads every line (newlines become commas), so check
# every line too: read alone stops at the first newline.
IFS=',' read -r -a parts <<< "$(printf '%s' "$prefixes" | tr '\n' ',')"
kept=0
for raw in "${parts[@]}"; do
  p="${raw#"${raw%%[![:space:]]*}"}"
  p="${p%"${p##*[![:space:]]}"}"
  [ -z "$p" ] && continue
  if [[ ! "$p" =~ $PUBLIC_NAME_RE ]]; then
    fail "app_config_key_prefixes entry '${p}' is not allowed. Only PUBLIC_ or <NAME>_PUBLIC_ prefixes reach a browser bundle."
  fi
  kept=$((kept + 1))
done
# A blank list would fall back to app-config-read's defaults, GHA_ included.
[ "$kept" -gt 0 ] || fail "app_config_key_prefixes has no prefix."

echo "OK pages-build-app inputs"
