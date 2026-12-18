#!/usr/bin/env bash
# Probe whether TOKEN can write contents in REPO, without writing anything
# (#56). A ref create with a deliberately invalid body answers 403 for a
# token without contents: write and 422 for one with it.
# Usage: TOKEN=... REPO=owner/name token-write-probe.sh 403|422
# Exits 0 when the answer matches the expected code.
set -euo pipefail
expect="${1:?usage: token-write-probe.sh 403|422}"
api="${GITHUB_API_URL:-https://api.github.com}"
code=""
for attempt in 1 2 3; do
  code="$(curl -sS -o /dev/null -w '%{http_code}' -X POST \
    -H "Authorization: Bearer ${TOKEN:?TOKEN is not set}" \
    -H 'Accept: application/vnd.github+json' \
    "${api}/repos/${REPO:?REPO is not set}/git/refs" \
    -d '{"ref":"refs/heads/autofix probe: invalid","sha":"0"}' || true)"
  case "$code" in 403 | 422) break ;; esac
  sleep $((attempt * 2))
done
if [ "$code" != "$expect" ]; then
  echo "::error::Token write probe answered ${code:-no response}; expected ${expect}."
  exit 1
fi
echo "OK token write probe: ${code} (expected ${expect})"
