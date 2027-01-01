#!/usr/bin/env bash
# actions/assets-build: validate, test and build.
set -euo pipefail
pnpm run --if-present validate
pnpm run --if-present test
pnpm run build
