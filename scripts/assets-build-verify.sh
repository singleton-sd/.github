#!/usr/bin/env bash
# actions/assets-build: verify the packed artifact.
set -euo pipefail
REPO_ROOT="$(cd "${GITHUB_ACTION_PATH}/../.." && pwd)"
node "${REPO_ROOT}/scripts/assets-publish.mjs" verify
