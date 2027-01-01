#!/usr/bin/env bash
# actions/app-config-read: the run's facts in the job summary. Names only,
# never a value.
set -euo pipefail
if [ -z "${GITHUB_STEP_SUMMARY:-}" ]; then
  echo "::error::GITHUB_STEP_SUMMARY is not set."
  exit 1
fi
action_ref="${ACTION_REF:-}"
if [ -z "$action_ref" ]; then
  action_ref_display="(empty; local path, see action_path)"
else
  action_ref_display="$action_ref"
fi
{
  echo "- keys applied: \`${COUNT:-0}\`"
  echo "- action_ref: \`${action_ref_display}\`"
  echo "- action_path: \`${ACTION_PATH}\`"
  echo "- workflow_ref: \`${WORKFLOW_REF}\`"
  echo "- sha: \`${HEAD_SHA}\`"
  echo
} >> "$GITHUB_STEP_SUMMARY"
