#!/usr/bin/env bash
# actions/assets-build: install the package lockfile.
set -euo pipefail
pnpm install --frozen-lockfile
