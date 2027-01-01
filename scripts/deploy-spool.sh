#!/usr/bin/env bash
# actions/deploy-spool: validate timeout, name the caller, then exec the
# Python client so a cancel reaches it.
set -euo pipefail
if [[ ! "${TIMEOUT_SECONDS}" =~ ^[0-9]{1,5}$ ]]; then
  echo "::error::timeout_seconds must be a whole number of seconds."
  exit 1
fi
REPO_ROOT="$(cd "${GITHUB_ACTION_PATH}/../.." && pwd)"
# GITHUB_STEP_SUMMARY: workflow_ref and HEAD_SHA (the line callers already see).
echo "- Caller workflow ref: \`${WORKFLOW_REF}\` at \`${HEAD_SHA}\`" >> "${GITHUB_STEP_SUMMARY}"
# exec: a cancel signals this process, so Python can withdraw the request.
exec python3 -I "${REPO_ROOT}/scripts/deploy-spool.py"
