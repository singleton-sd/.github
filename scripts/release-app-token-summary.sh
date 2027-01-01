#!/usr/bin/env bash
# actions/release-app-token: the run's facts in the job summary. Names only,
# never a value. Reads KEY_SOURCE, CONFIG_READ, MINTED, TOKEN_REPO,
# WORKFLOW_REF and HEAD_SHA.
set -euo pipefail
if [ -z "${GITHUB_STEP_SUMMARY:-}" ]; then
  echo "::error::GITHUB_STEP_SUMMARY is not set."
  exit 1
fi
{
  echo "## singleton-release App token"
  echo
  echo "- key source: \`${KEY_SOURCE}\`"
  if [ "${KEY_SOURCE}" = oidc ]; then
    echo "- config source: \`app-config\` (platform:GHA_RELEASE_APP_ID, platform:GHA_RELEASE_KEY_VAULT_NAME), read: \`${CONFIG_READ}\`"
  fi
  echo "- token minted: \`${MINTED}\`"
  echo "- repository: \`${TOKEN_REPO}\`"
  echo "- workflow_ref: \`${WORKFLOW_REF}\`"
  echo "- sha: \`${HEAD_SHA}\`"
  echo
} >> "$GITHUB_STEP_SUMMARY"
