#!/usr/bin/env bash
# Decide whether db-template-sync.yml's sync job runs (engineering#162).
# No token, no checkout of the caller. Prints two lines for GITHUB_OUTPUT:
#   state=sync|dry_run|skipped
#   reason=<one line>
# Skips (never fails) in db-template itself and while any of the two App
# IDs or two private keys is missing (rules/ci.md, Template sync). Fails
# only on a malformed App ID or dry_run value.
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

TEMPLATE="singleton-sd/db-template"
repo="${REPOSITORY:-}"
source_id="${SOURCE_APP_ID:-}"
target_id="${TARGET_APP_ID:-}"
dry="${DRY_RUN:-false}"

[ -n "${repo}" ] || fail "REPOSITORY is required."
case "${dry}" in
  true|false) ;;
  *) fail "dry_run must be true or false (got '${dry}')." ;;
esac
for pair in "source_app_id:${source_id}" "target_app_id:${target_id}"; do
  value="${pair#*:}"
  if [ -n "${value}" ] && ! [[ "${value}" =~ ^[1-9][0-9]{0,11}$ ]]; then
    fail "${pair%%:*} must be a numeric GitHub App ID."
  fi
done

emit() {
  printf 'state=%s\nreason=%s\n' "$1" "$2"
}

# Repository names are case-insensitive on GitHub.
if [ "${repo,,}" = "${TEMPLATE}" ]; then
  emit skipped "This is db-template itself: a template never syncs from itself. The workflow runs in <p>-db copies."
  exit 0
fi

missing=()
[ -n "${source_id}" ] || missing+=("source_app_id")
[ "${HAS_SOURCE_KEY:-false}" = "true" ] || missing+=("source_app_private_key")
[ -n "${target_id}" ] || missing+=("target_app_id")
[ "${HAS_TARGET_KEY:-false}" = "true" ] || missing+=("target_app_private_key")
if [ "${#missing[@]}" -gt 0 ]; then
  list="$(IFS=,; echo "${missing[*]}")"
  emit skipped "No sync credential yet (missing: ${list//,/, }). Until it is set, apply template releases by hand (db-template README, \"Updating a copy\")."
  exit 0
fi

if [ "${dry}" = "true" ]; then
  emit dry_run "Credentials present; dry_run: the sync job (tokens and the action) did not run."
  exit 0
fi

emit sync "Credentials present: the sync job opens a PR if a newer db-template release exists."
