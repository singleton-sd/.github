#!/usr/bin/env bash
# actions/setup-pnpm-node: create the pnpm store directory so setup-node's
# cache restore has a place to land.
set -euo pipefail
store="$(pnpm store path --silent)"
mkdir -p "$store"
