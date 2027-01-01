#!/usr/bin/env bash
# actions/setup-pnpm-node: the run's facts in the job summary. Names and
# versions only.
set -euo pipefail
if [ -z "${GITHUB_STEP_SUMMARY:-}" ]; then
  echo "::error::GITHUB_STEP_SUMMARY is not set."
  exit 1
fi
if [ "${NODE_SOURCE}" = "default" ]; then
  source_label="default (docs/versions.md)"
else
  source_label="${NODE_VERSION_FILE}"
fi
action_ref="${ACTION_REF:-}"
if [ -z "$action_ref" ]; then
  action_ref_display="(empty; local path, see action_path)"
else
  action_ref_display="$action_ref"
fi
{
  echo "## setup-pnpm-node"
  echo
  echo "- pnpm: \`${PNPM_VERSION}\`"
  echo "- node: \`${NODE_VERSION}\` (source: \`${source_label}\`)"
  echo "- action_ref: \`${action_ref_display}\`"
  echo "- action_path: \`${ACTION_PATH}\`"
  echo "- workflow_ref: \`${WORKFLOW_REF}\`"
  echo "- sha: \`${HEAD_SHA}\`"
  echo
} >> "$GITHUB_STEP_SUMMARY"
