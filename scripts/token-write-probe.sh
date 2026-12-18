#!/usr/bin/env bash
# Probe whether TOKEN can write contents in REPO, without writing anything
# (#56). It deletes a branch that does not exist: a token without
# contents: write answers 403, one with it answers 422 ("Reference does not
# exist"). A DELETE has no body, so GitHub checks permission first (a create
# with an invalid body answers 422 to both, so it cannot tell them apart).
# The branch name is unique to the run, so nothing real is ever deleted.
# Usage: TOKEN=... REPO=owner/name token-write-probe.sh 403|422
# Exits 0 when the answer matches the expected code.
set -euo pipefail
expect="${1:?usage: token-write-probe.sh 403|422}"
api="${GITHUB_API_URL:-https://api.github.com}"
nonce="$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n')"
ref="heads/autofix-write-probe-absent-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-0}-${nonce}"
code=""
for attempt in 1 2 3; do
  code="$(curl -sS -o /dev/null -w '%{http_code}' -X DELETE \
    -H "Authorization: Bearer ${TOKEN:?TOKEN is not set}" \
    -H 'Accept: application/vnd.github+json' \
    "${api}/repos/${REPO:?REPO is not set}/git/refs/${ref}" || true)"
  case "$code" in 403 | 422) break ;; esac
  sleep $((attempt * 2))
done
if [ "$code" != "$expect" ]; then
  echo "::error::Token write probe answered ${code:-no response}; expected ${expect}."
  exit 1
fi
echo "OK token write probe: ${code} (expected ${expect})"
