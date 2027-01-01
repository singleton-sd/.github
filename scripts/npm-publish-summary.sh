#!/usr/bin/env bash
# actions/npm-publish: the run's facts in the job summary. Names and
# publish outcome only, never a token or tarball bytes.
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
tarball_display="${TARBALL:-n/a}"
integrity_display="${INTEGRITY:-n/a}"
if [ "${PUBLISHED}" = true ]; then
  published_display="yes"
else
  published_display="no"
fi
{
  echo "## npm-publish"
  echo
  echo "- package: \`${PKG_NAME}\`"
  echo "- version: \`${PKG_VERSION}\`"
  echo "- tarball: \`${tarball_display}\`"
  echo "- integrity: \`${integrity_display}\`"
  echo "- published: ${published_display}"
  if [ "${SKIP}" = true ]; then
    echo "- skipped: already published"
  elif [ -n "${REASON}" ]; then
    echo "- reason: \`${REASON}\`"
  fi
  echo "- action_ref: \`${action_ref_display}\`"
  echo "- action_path: \`${ACTION_PATH}\`"
  echo "- workflow_ref: \`${WORKFLOW_REF}\`"
  echo "- sha: \`${HEAD_SHA}\`"
  echo
} >> "$GITHUB_STEP_SUMMARY"
