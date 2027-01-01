#!/usr/bin/env bash
# actions/setup-pnpm-node: refuse a version input. pnpm comes from
# package.json#packageManager and Node from the version file (or the
# docs/versions.md default).
set -euo pipefail
if [ -n "${FORBIDDEN_VERSION}" ]; then
  echo "::error::Do not pass a version input. pnpm comes from package.json#packageManager and Node comes from the version file (or the docs/versions.md default)."
  exit 1
fi
