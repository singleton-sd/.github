#!/usr/bin/env bash
# actions/assets-build: plan the package name, version, tarball and archive.
set -euo pipefail
REPO_ROOT="$(cd "${GITHUB_ACTION_PATH}/../.." && pwd)"
node "${REPO_ROOT}/scripts/assets-publish.mjs" plan
