#!/usr/bin/env bash
# Decide whether app-template-update.yml's update job runs (.github#550).
# No token, no checkout of the caller. Prints two lines for GITHUB_OUTPUT:
#   state=update|skipped
#   reason=<one line>
# Skips (never fails) in the template itself and while any of the two App IDs
# or two private keys is missing (handbook rules/ci.md, "Template updater").
# Fails only on a wrong template, App ID or dry_run value.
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

repo="${REPOSITORY:-}"
template="${TEMPLATE:-}"
[ -n "${repo}" ] || fail "REPOSITORY is required."
# The same list as TEMPLATES in scripts/template-update.mjs.
case "${template}" in
  nest-service-template|react-app-template) ;;
  *) fail "template must be nest-service-template or react-app-template (got '${template}')." ;;
esac
case "${DRY_RUN:-false}" in
  true|false) ;;
  *) fail "dry_run must be true or false (got '${DRY_RUN}')." ;;
esac
for pair in "source_app_id:${SOURCE_APP_ID:-}" "target_app_id:${TARGET_APP_ID:-}"; do
  value="${pair#*:}"
  if [ -n "${value}" ] && ! [[ "${value}" =~ ^[1-9][0-9]{0,11}$ ]]; then
    fail "${pair%%:*} must be a numeric GitHub App ID."
  fi
done

emit() {
  printf 'state=%s\nreason=%s\n' "$1" "$2"
}

# Repository names are case-insensitive on GitHub.
case "${repo,,}" in
  singleton-sd/nest-service-template|singleton-sd/react-app-template)
    emit skipped "This is a template itself: nothing updates it. The workflow runs in the repos made from it."
    exit 0
    ;;
esac

missing=()
[ -n "${SOURCE_APP_ID:-}" ] || missing+=("source_app_id")
[ "${HAS_SOURCE_KEY:-false}" = "true" ] || missing+=("source_app_private_key")
[ -n "${TARGET_APP_ID:-}" ] || missing+=("target_app_id")
[ "${HAS_TARGET_KEY:-false}" = "true" ] || missing+=("target_app_private_key")
if [ "${#missing[@]}" -gt 0 ]; then
  list="$(IFS=,; echo "${missing[*]}")"
  emit skipped "No credentials yet (missing: ${list//,/, }). Until they are set, update by hand (docs/template-update.md of singleton-sd/.github)."
  exit 0
fi

emit update "Credentials present: the update job looks for a newer ${template} release."
