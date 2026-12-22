#!/usr/bin/env bash
# Tests for scripts/lib-publish-storybook-guard.sh (.github#125): the
# Storybook deploy refuses pull request events and every ref but the
# default branch, before any token is read.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
S="${ROOT}/scripts/lib-publish-storybook-guard.sh"
fails=0
ACC=0123456789abcdef0123456789abcdef

run() { env -i PATH="${PATH}" "$@" bash "${S}" 2>&1; }
ok() {
  local n="$1"; shift
  if out="$(run "$@")"; then echo "OK ${n}"; else echo "FAIL ${n}: refused: ${out}"; fails=1; fi
}
bad() {
  local n="$1" needle="$2"; shift 2
  if out="$(run "$@")"; then
    echo "FAIL ${n}: accepted"; fails=1
  elif [[ "${out}" != *"${needle}"* ]]; then
    echo "FAIL ${n}: message lacks '${needle}': ${out}"; fails=1
  else
    echo "OK ${n}"
  fi
}

MAIN=(PROJECT=ssd-kit-ui-storybook ACCOUNT_ID="${ACC}" EVENT_NAME=push GITHUB_REF=refs/heads/main DEFAULT_BRANCH=main AZURE_CLIENT_ID=c AZURE_TENANT_ID=t)

ok "push on the default branch" "${MAIN[@]}"
ok "dispatch on the default branch" "${MAIN[@]}" EVENT_NAME=workflow_dispatch
ok "default branch named trunk" "${MAIN[@]}" GITHUB_REF=refs/heads/trunk DEFAULT_BRANCH=trunk
ok "inputs only (build job)" PROJECT=ssd-kit-ui-storybook ACCOUNT_ID="${ACC}" CHECK_REF=false

bad "pull_request on the default branch name" "never runs on 'pull_request'" "${MAIN[@]}" EVENT_NAME=pull_request
bad "pull_request merge ref" "never runs on 'pull_request'" "${MAIN[@]}" EVENT_NAME=pull_request GITHUB_REF=refs/pull/7/merge
bad "pull_request_target" "never runs on 'pull_request_target'" "${MAIN[@]}" EVENT_NAME=pull_request_target
bad "merge_group" "never runs on 'merge_group'" "${MAIN[@]}" EVENT_NAME=merge_group
bad "no event name" "never runs on" "${MAIN[@]}" EVENT_NAME=
bad "feature branch push" "only runs from the default branch refs/heads/main (ref is refs/heads/feature/x)" "${MAIN[@]}" GITHUB_REF=refs/heads/feature/x
bad "tag push" "ref is refs/tags/v1.2.3" "${MAIN[@]}" GITHUB_REF=refs/tags/v1.2.3
bad "main when the default branch is trunk" "refs/heads/trunk (ref is refs/heads/main)" "${MAIN[@]}" DEFAULT_BRANCH=trunk
bad "branch named like main/x" "ref is refs/heads/main/x" "${MAIN[@]}" GITHUB_REF=refs/heads/main/x
bad "no default branch in the event" "has no default branch" "${MAIN[@]}" DEFAULT_BRANCH=
bad "no client id" "AZURE_RELEASE_CLIENT_ID" "${MAIN[@]}" AZURE_CLIENT_ID=
bad "no tenant id" "AZURE_TENANT_ID" "${MAIN[@]}" AZURE_TENANT_ID=
bad "bad project name" "storybook_pages_project" "${MAIN[@]}" PROJECT=Bad_Name
bad "project with a trailing dash" "storybook_pages_project" "${MAIN[@]}" PROJECT=kit-
bad "empty project" "storybook_pages_project" "${MAIN[@]}" PROJECT=
bad "short account id" "storybook_cloudflare_account_id" "${MAIN[@]}" ACCOUNT_ID=abc
bad "upper-case account id" "storybook_cloudflare_account_id" "${MAIN[@]}" ACCOUNT_ID=0123456789ABCDEF0123456789ABCDEF
bad "empty account id, build job" "storybook_cloudflare_account_id" PROJECT=ssd-kit-ui-storybook ACCOUNT_ID= CHECK_REF=false
bad "bad CHECK_REF" "CHECK_REF must be" "${MAIN[@]}" CHECK_REF=yes

if [ "${fails}" -ne 0 ]; then exit 1; fi
echo "lib-publish-storybook-guard: all cases passed"
