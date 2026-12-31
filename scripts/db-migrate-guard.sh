#!/usr/bin/env bash
# Validate db-migrate.yml inputs before any spool request (FR-DBW-01,
# singleton-sd/.github#28). Inputs arrive through env:; never interpolate
# workflow inputs into run:.
#   DRY_RUN, GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_REPOSITORY, APP, DIGEST,
#   TIMEOUT_SECONDS
# Prints app=<name> and digest=<sha256:...> for GITHUB_OUTPUT.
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

dry_run="${DRY_RUN:-false}"
case "${dry_run}" in
  true | false) ;;
  *) fail "dry_run must be true or false." ;;
esac

# A live run only from a push to main: never a branch, tag, PR, dispatch
# from another ref or a fork (rules/deploys.md, TC-DBW-01-02).
if [ "${dry_run}" != "true" ]; then
  if [ "${GITHUB_EVENT_NAME:-}" != "push" ] || [ "${GITHUB_REF:-}" != "refs/heads/main" ]; then
    fail "db-migrate only runs on a push to main (event ${GITHUB_EVENT_NAME:-(empty)}, ref ${GITHUB_REF:-(empty)}). Use dry_run: true elsewhere."
  fi
fi

# The job's timeout-minutes is 30: the wait must end before the job is
# killed, so the client still withdraws an unclaimed request itself.
timeout="${TIMEOUT_SECONDS:-1500}"
if [[ ! "${timeout}" =~ ^[0-9]{1,4}$ ]] || [ "${timeout}" -lt 1 ] || [ "${timeout}" -gt 1500 ]; then
  fail "timeout_seconds must be a whole number from 1 to 1500 (the job stops at 30 minutes)."
fi

app="${APP:-}"
if [ -z "${app}" ]; then
  app="${GITHUB_REPOSITORY:-}"
  app="${app#*/}"
  app="$(printf '%s' "${app}" | tr '[:upper:]' '[:lower:]')"
fi
if [[ ! "${app}" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]]; then
  fail "invalid app '${app}': use [a-z0-9-] (the runner spool is /opt/gha-runner-<app>/deploy-spool)."
fi

digest="${DIGEST:-}"
if [ -z "${digest}" ]; then
  if [ "${dry_run}" != "true" ]; then
    fail "digest is required: pass needs.<image job>.outputs.digest from app-image.yml."
  fi
  # app-image.yml pushes nothing on dry_run, so it has no digest to give.
  digest="sha256:$(printf '0%.0s' $(seq 1 64))"
  echo "::notice::dry_run without a digest: using the all-zero placeholder digest." >&2
elif [[ ! "${digest}" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  fail "digest must be sha256:<64 lower-case hex> (migrate by digest, never by tag)."
fi

echo "app=${app}"
echo "digest=${digest}"
