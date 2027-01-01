#!/usr/bin/env bash
# Fail unless this repository may deploy this Pages project (.github#463).
# pages-deploy-app.yml's deploy job runs it before the Azure login: the
# Cloudflare token can edit every Pages project on the account.
# Env: PROJECT, GITHUB_REPOSITORY and GITHUB_EVENT_NAME. The list is
# pages-deploy-app-projects.txt, one "<owner>/<repo> <pages-project>" a line.
set -euo pipefail

fail() {
  # Encode %, CR and LF for the workflow command (.github#197).
  local msg="${1//'%'/%25}"
  msg="${msg//$'\r'/%0D}"
  msg="${msg//$'\n'/%0A}"
  echo "::error::${msg}"
  exit 1
}

case "${GITHUB_EVENT_NAME:-}" in
  push | workflow_dispatch) ;;
  *) fail "Only a push or workflow_dispatch deploys, not this event." ;;
esac
# One line each, so the search below looks for one whole line.
[[ "${GITHUB_REPOSITORY:-}" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ ]] || fail "GITHUB_REPOSITORY is not owner/name."
[[ "${PROJECT:-}" =~ ^[a-z0-9][a-z0-9-]*$ ]] || fail "PROJECT is not a Pages project name."
list="$(dirname "${BASH_SOURCE[0]}")/pages-deploy-app-projects.txt"
if ! grep -Fxq -- "${GITHUB_REPOSITORY} ${PROJECT}" "${list}"; then
  fail "${GITHUB_REPOSITORY} may not deploy the Pages project ${PROJECT}: scripts/pages-deploy-app-projects.txt in singleton-sd/.github does not list it. Add it there, and once v1 has the line start a new run with dry_run off (a kit whose packages are already published: with resume_tag). Re-running this run's failed jobs reads the old list."
fi
echo "${GITHUB_REPOSITORY} may deploy ${PROJECT}."
