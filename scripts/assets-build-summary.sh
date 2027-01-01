#!/usr/bin/env bash
# actions/assets-build: job summary.
# GITHUB_STEP_SUMMARY: workflow_ref and HEAD_SHA (built commit is git HEAD,
# not github.sha: a publish build checks out the release tag).
set -euo pipefail
if [ -z "${GITHUB_STEP_SUMMARY:-}" ]; then
  echo "::error::GITHUB_STEP_SUMMARY is not set."
  exit 1
fi
built="$(git -C "${GITHUB_WORKSPACE}" rev-parse HEAD 2>/dev/null || echo unknown)"
{
  echo "## assets-build"
  echo
  echo "- Workflow ref: \`${WORKFLOW_REF}\`"
  echo "- Built commit: \`${built}\`"
  echo "- Package: \`${NAME:-unknown}@${VERSION:-unknown}\`"
} >> "${GITHUB_STEP_SUMMARY}"
