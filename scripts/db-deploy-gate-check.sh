#!/usr/bin/env bash
# Decide whether db-deploy-gate.yml's CI-wait job runs (singleton-sd/.github#530).
# No token, no checkout of the caller. Prints ready= and runs_on= for
# GITHUB_OUTPUT. Skips (never fails) in db-template itself, off main, and
# while DB_MIGRATE_RUNS_ON / migrate_runs_on is empty. Fails a public repo
# and a label list without self-hosted and the repo name.
#
#   REPOSITORY, REF, VISIBILITY, RUNS_ON, RUNNER_NAME, GITHUB_OUTPUT,
#   GITHUB_STEP_SUMMARY
set -euo pipefail

fail() {
  # Workflow command data: encode %, CR and LF so an input quoted in the
  # message cannot end it or start another command (.github#197).
  local raw="${1}"
  local msg="${raw//'%'/%25}"
  msg="${msg//$'\r'/%0D}"
  msg="${msg//$'\n'/%0A}"
  echo "::error::${msg}" >&2
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    { echo "## Deploy failed"; echo; echo "${raw}"; } >> "${GITHUB_STEP_SUMMARY}"
  fi
  exit 1
}

out() {
  printf '%s\n' "$1"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf '%s\n' "$1" >> "${GITHUB_OUTPUT}"
  fi
}

skip() {
  local raw="${1}"
  local msg="${raw//'%'/%25}"
  msg="${msg//$'\r'/%0D}"
  msg="${msg//$'\n'/%0A}"
  out "ready=false"
  echo "::notice::${msg}"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    { echo "## Deploy skipped"; echo; echo "${raw}"; } >> "${GITHUB_STEP_SUMMARY}"
  fi
}

repo="${REPOSITORY:-}"
ref="${REF:-}"
visibility="${VISIBILITY:-}"
runs_on="${RUNS_ON:-}"

if [ "${repo}" = "singleton-sd/db-template" ]; then
  skip "This is db-template itself: the template has no target database, so nothing deploys. The workflow runs in <p>-db copies."
  exit 0
fi
if [ "${ref}" != "refs/heads/main" ]; then
  skip "Deploy runs only on a push to main (ref is ${ref})."
  exit 0
fi
if [ -z "${runs_on}" ]; then
  skip "Deploy is off: the Actions variable DB_MIGRATE_RUNS_ON is not set. Set it once this repo has its own runner and the hook runs kind db-migrate (README \"Use this template\" step 9; TODO engineering#63, https://github.com/singleton-sd/engineering/issues/63). Until then no migration reaches the database."
  exit 0
fi

# Turned on: fail rather than skip on a bad setting, so it is not silent.
if [ "${visibility}" != "private" ]; then
  fail "This repo is not private: the db-migrate spool hook serves private <p>-db repos only (engineering rules/deploys.md). Nothing was built or migrated."
fi

# A JSON list of non-empty label strings with self-hosted and the repo name (the label
# of the repo's own runner, rules/deploys.md; the same name db-migrate uses for app).
name="$(printf '%s' "${repo#*/}" | tr '[:upper:]' '[:lower:]')"
if ! command -v python3>/dev/null; then
  fail "python3"" is missing on this runner (${RUNNER_NAME:-unknown}); the runner image must provide it. Nothing was built or migrated."
fi
if ! labels="$(python3 -I -c '
import json, sys
v = json.loads(sys.argv[1])
ok = isinstance(v, list) and v and all(isinstance(x, str) and x.strip() for x in v)
if not ok or "self-hosted" not in v or sys.argv[2] not in v:
    sys.exit(1)
print(json.dumps(v, separators=(",", ":")))
' "${runs_on}" "${name}" 2>/dev/null)"; then
  fail "DB_MIGRATE_RUNS_ON must be a JSON list of runner labels that includes \"self-hosted\" and \"${name}\" (this repo's own runner), for example [\"self-hosted\",\"${name}\"] (README \"Use this template\" step 9). Nothing was built or migrated."
fi

out "ready=true"
out "runs_on=${labels}"
