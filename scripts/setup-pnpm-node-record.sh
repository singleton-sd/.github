#!/usr/bin/env bash
# actions/setup-pnpm-node: write the installed Node version to outputs.
set -euo pipefail
ver="$(node -v)"
ver="${ver#v}"
echo "node-version=${ver}" >> "$GITHUB_OUTPUT"
echo "Resolved Node version: ${ver}"
echo "Resolved pnpm version (runtime): $(pnpm --version)"
