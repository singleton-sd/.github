#!/usr/bin/env bash
# lib-publish.yml starts Redis with docker run (#42); app-verify.yml uses a
# services: entry. Both must pin the same Redis image digest.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
pins() {
  grep -oE 'redis@sha256:[0-9a-f]{64}' "$ROOT/.github/workflows/$1" | sort -u
}
verify="$(pins app-verify.yml)"
lib="$(pins lib-publish.yml)"
[ "$(printf '%s\n' "$verify" | wc -l)" -eq 1 ] && [ -n "$verify" ] || { echo "FAIL app-verify.yml must pin exactly one Redis digest: $verify"; exit 1; }
[ "$lib" = "$verify" ] || { echo "FAIL lib-publish.yml Redis pin ($lib) differs from app-verify.yml ($verify)"; exit 1; }
echo "OK redis image pin matches: $verify"
