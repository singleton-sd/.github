#!/usr/bin/env bash
# actions/azure-oidc-login: the run's facts in the job summary. Names only,
# never a value. Reads AZURE_OIDC_SECRETS (only whether it is empty),
# WORKFLOW_REF, HEAD_SHA and RUN_ID.
set -euo pipefail
if [ -z "${GITHUB_STEP_SUMMARY:-}" ]; then
  echo "::error::GITHUB_STEP_SUMMARY is not set."
  exit 1
fi
utc="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
{
  if [ -z "${AZURE_OIDC_SECRETS:-}" ]; then
    echo "## Azure OIDC login"
    echo
    echo "No Key Vault secrets were requested."
    echo
  fi
  echo "- workflow_ref: \`${WORKFLOW_REF}\`"
  echo "- sha: \`${HEAD_SHA}\`"
  echo "- run id: \`${RUN_ID}\`"
  echo "- utc: \`${utc}\`"
  echo
} >> "$GITHUB_STEP_SUMMARY"
