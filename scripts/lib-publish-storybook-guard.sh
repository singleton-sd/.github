#!/usr/bin/env bash
# Checks for lib-publish's optional Storybook deploy to Cloudflare Pages
# (.github#125). The storybook-build job runs it with CHECK_REF=false to
# fail early on a bad input; the storybook-deploy job runs it with
# CHECK_REF=true before it reads any token.
#
#   PROJECT          Cloudflare Pages project name (required)
#   ACCOUNT_ID       Cloudflare account id, 32 lower-case hex (required)
#   CHECK_REF        true|false (default true)
#   EVENT_NAME       github.event_name (with CHECK_REF=true)
#   GITHUB_REF       the run's ref (with CHECK_REF=true)
#   DEFAULT_BRANCH   github.event.repository.default_branch (with CHECK_REF=true)
#   AZURE_CLIENT_ID  OIDC client id (with CHECK_REF=true)
#   AZURE_TENANT_ID  OIDC tenant id (with CHECK_REF=true)
#
# The Cloudflare token can edit every Pages project on the account, and a
# branch can change its own workflow, so no pull request run and no ref but
# the default branch may read it (engineering#434, .github#129).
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

project="${PROJECT:-}"
account="${ACCOUNT_ID:-}"
check_ref="${CHECK_REF:-true}"

case "${check_ref}" in
  true|false) ;;
  *) fail "CHECK_REF must be true or false (got '${check_ref}')." ;;
esac

# Cloudflare Pages project names: lower-case letters, digits and '-', at
# most 58 characters, not starting or ending with '-'.
if [[ ! "${project}" =~ ^[a-z0-9]([a-z0-9-]{0,56}[a-z0-9])?$ ]]; then
  fail "storybook_pages_project must be a Cloudflare Pages project name (lower-case letters, digits and '-', at most 58 characters); got '${project}'."
fi
if [[ ! "${account}" =~ ^[0-9a-f]{32}$ ]]; then
  fail "storybook_cloudflare_account_id must be 32 lower-case hex characters when storybook_pages_project is set."
fi

if [ "${check_ref}" = "false" ]; then
  echo "OK Storybook inputs: project ${project}"
  exit 0
fi

event="${EVENT_NAME:-}"
ref="${GITHUB_REF:-}"
default_branch="${DEFAULT_BRANCH:-}"

case "${event}" in
  pull_request|pull_request_target|pull_request_review|pull_request_review_comment|merge_group|"")
    fail "The Storybook deploy never runs on '${event:-an unknown event}' events: no pull request run may read the Cloudflare token (engineering#434). The npm publish is not affected."
    ;;
esac
if [ -z "${default_branch}" ]; then
  fail "The event has no default branch, so the Storybook deploy cannot check the ref (ref is ${ref:-empty}). Nothing was deployed."
fi
if [ "${ref}" != "refs/heads/${default_branch}" ]; then
  fail "The Storybook deploy only runs from the default branch refs/heads/${default_branch} (ref is ${ref:-empty}). Nothing was deployed."
fi
if [ -z "${AZURE_CLIENT_ID:-}" ] || [ -z "${AZURE_TENANT_ID:-}" ]; then
  fail "The Storybook deploy needs vars.AZURE_RELEASE_CLIENT_ID (or storybook_azure_client_id) and vars.AZURE_TENANT_ID to read the Cloudflare token over OIDC. Nothing was deployed."
fi
echo "OK Storybook deploy of ${project} from ${ref} (${event})"
