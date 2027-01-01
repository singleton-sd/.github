#!/usr/bin/env bash
# Wait until the caller's CI workflow passed on this commit
# (singleton-sd/.github#530). Uses gh api with GH_TOKEN (the job token).
# Prints passed=true|false for GITHUB_OUTPUT.
#
#   REPOSITORY, SHA, CI_WORKFLOW, RUNNER_NAME, GITHUB_OUTPUT,
#   GITHUB_STEP_SUMMARY, WAIT_SECONDS (default 5100), SLEEP_SECONDS (default 30)
set -euo pipefail

out() {
  printf '%s\n' "$1"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf '%s\n' "$1" >> "${GITHUB_OUTPUT}"
  fi
}

stop() {
  # Workflow command data: encode %, CR and LF so an input quoted in the
  # message cannot end it or start another command (.github#197).
  local raw="${2}"
  local msg="${raw//'%'/%25}"
  msg="${msg//$'\r'/%0D}"
  msg="${msg//$'\n'/%0A}"
  echo "::error::${msg}" >&2
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    { echo "## Deploy stopped: ${1}"; echo; echo "${raw}"; } >> "${GITHUB_STEP_SUMMARY}"
  fi
  exit 1
}

# A missing gh would look like a transient error below and wait out the 85 minutes.
if ! command -v gh > /dev/null; then
  stop "gh CLI missing" "The gh CLI is missing on this runner (${RUNNER_NAME:-unknown}); the runner image must provide it. Nothing was built or migrated."
fi

repo="${REPOSITORY:-}"
sha="${SHA:-}"
workflow="${CI_WORKFLOW:-ci.yml}"
wait_seconds="${WAIT_SECONDS:-5100}"
sleep_seconds="${SLEEP_SECONDS:-30}"

if [ -z "${repo}" ] || [ -z "${sha}" ]; then
  stop "GitHub API refused" "REPOSITORY and SHA are required. Nothing was built or migrated."
fi
if ! [[ "${workflow}" =~ ^[A-Za-z0-9._-]+\.ya?ml$ ]]; then
  stop "GitHub API refused" "ci_workflow must be a workflow filename such as ci.yml (got '${workflow}'). Nothing was built or migrated."
fi
if ! [[ "${wait_seconds}" =~ ^[0-9]+$ ]] || ! [[ "${sleep_seconds}" =~ ^[0-9]+$ ]]; then
  stop "GitHub API refused" "WAIT_SECONDS and SLEEP_SECONDS must be whole numbers. Nothing was built or migrated."
fi

# GitHub API call (runs in $(...), so it cannot exit the step): returns 2 on a 4xx that is
# not a rate limit (ci.yml missing, no access: waiting cannot fix it), 1 on any other
# error. GitHub reports rate limits as 429 or as 403 with "rate limit" in the message.
err="$(mktemp)"
trap 'rm -f "${err}"' EXIT
api() {
  if gh api "$@" 2> "${err}"; then return 0; fi
  echo "::warning::GitHub API error on ${1}: $(head -c 200 "${err}" | tr '\n' ' ')" >&2
  if grep -Eq 'HTTP 4[0-9][0-9]' "${err}" && ! grep -Eqi 'HTTP 429|rate limit' "${err}"; then return 2; fi
  return 1
}
refused() {
  stop "GitHub API refused" "gh api ${1}: $(head -c 300 "${err}" | tr '\n' ' '). Nothing was built or migrated."
}

# Poll every 30 s for 85 minutes of wall time (the job stops at 100).
while [ "${SECONDS}" -lt "${wait_seconds}" ]; do
  rc=0
  path="repos/${repo}/actions/workflows/${workflow}/runs?head_sha=${sha}&event=push&branch=main&per_page=1"
  run="$(api "${path}" --jq '.workflow_runs[0] // {} | "\(.status // "none") \(.conclusion // "none") \(.html_url // "")"')" || rc=$?
  if [ "${rc}" = 2 ]; then refused "${path}"; fi
  if [ "${rc}" != 0 ]; then
    sleep "${sleep_seconds}"
    continue
  fi
  read -r status conclusion url <<< "${run}"
  if [ "${status}" != "completed" ]; then
    sleep "${sleep_seconds}"
    continue
  fi
  if [ "${conclusion}" = "success" ]; then
    echo "CI passed on ${sha}: ${url}"
    out "passed=true"
    exit 0
  fi
  # ci.yml cancels a pending main run when a newer push arrives. Only then is a cancelled
  # run superseded: main has moved on, and that push's deploy migrates this commit's files.
  if [ "${conclusion}" = "cancelled" ]; then
    rc=0
    head="$(api "repos/${repo}/commits/main" --jq .sha)" || rc=$?
    if [ "${rc}" = 2 ]; then refused "repos/${repo}/commits/main"; fi
    if [ "${rc}" != 0 ]; then
      sleep "${sleep_seconds}"
      continue
    fi
    # Superseded only if the newer head has its own ci.yml push run (so its deploy runs);
    # otherwise (a [skip ci] push, a manual cancel) stop red below.
    newer=0
    if [ "${head}" != "${sha}" ]; then
      path="repos/${repo}/actions/workflows/${workflow}/runs?head_sha=${head}&event=push&branch=main&per_page=1"
      newer="$(api "${path}" --jq .total_count)" || rc=$?
      if [ "${rc}" = 2 ]; then refused "${path}"; fi
      if [ "${rc}" != 0 ]; then
        sleep "${sleep_seconds}"
        continue
      fi
    fi
    if [ "${newer}" -gt 0 ]; then
      msg="CI on ${sha} was cancelled and main has moved on to ${head}: that push's deploy migrates this commit's files too. Nothing was built or migrated here."
      out "passed=false"
      echo "::notice::${msg}"
      if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
        { echo "## Deploy skipped: superseded"; echo; echo "${msg}"; } >> "${GITHUB_STEP_SUMMARY}"
      fi
      exit 0
    fi
  fi
  stop "CI did not pass" "CI on ${sha} ended ${conclusion} (${url}): nothing was built or migrated. Fix main; after a CI re-run passes, re-run this deploy."
done
stop "CI did not finish" "CI on ${sha} did not finish within 85 minutes: nothing was built or migrated. Re-run this deploy once it passes."
