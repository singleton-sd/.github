#!/usr/bin/env bash
# .github#188: scripts/npm-backport-tag.sh decides when the npm job publishes
# under the backport dist-tag instead of moving latest.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
S="$ROOT/scripts/npm-backport-tag.sh"
fail() { echo "FAIL: $1" >&2; exit 1; }

# expect <version> <latest> <expected stdout>
expect() {
  local got
  got="$(bash "$S" "$1" "$2")" || fail "$1 vs '$2' exited non-zero"
  [ "$got" = "$3" ] || fail "$1 vs '$2': expected '$3', got '$got'"
}
expect 0.9.1 0.10.0 backport   # numeric, not text: 10 > 9
expect 1.2.9 1.2.10 backport
expect 0.9.9 1.0.0 backport
expect 0.10.1 0.10.0 ""        # newer
expect 1.2.10 1.2.9 ""
expect 2.0.0 1.99.99 ""
expect 1.0.0 1.0.0 ""          # equal: the already-published no-op path
expect 0.1.0 "" ""             # first publish: no latest yet

# Anything that is not X.Y.Z fails rather than guessing.
for bad in "1.0" "v1.0.0" "1.0.0-rc.1" "01.0.0" ""; do
  if bash "$S" "$bad" 1.0.0 >/dev/null 2>&1; then fail "version '$bad' was accepted"; fi
done
if bash "$S" 1.0.0 1.1.0-rc.1 >/dev/null 2>&1; then fail "a non X.Y.Z latest was accepted"; fi
echo "npm-backport-tag: ok"
