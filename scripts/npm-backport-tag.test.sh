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

# exit_code <version> <latest>: the script's exit code, stdout discarded.
exit_code() { local rc=0; bash "$S" "$1" "$2" >/dev/null 2>&1 || rc=$?; echo "$rc"; }

# A VERSION that is not X.Y.Z is a real error: exit 1, never 2, so the npm
# job cannot mistake it for a non X.Y.Z latest and publish anyway.
for bad in "1.0" "v1.0.0" "1.0.0-rc.1" "01.0.0" ""; do
  rc="$(exit_code "$bad" 1.0.0)"
  [ "$rc" = 1 ] || fail "version '$bad': expected exit 1, got $rc"
  rc="$(exit_code "$bad" 1.0.0-rc.1)"
  [ "$rc" = 1 ] || fail "version '$bad' with a non X.Y.Z latest: expected exit 1, got $rc"
done

# .github#230: a latest that is set but not X.Y.Z (a pre-release, or junk)
# exits exactly 2 and prints the latest-not-semver marker; the npm job warns
# and publishes with no backport tag.
for bad in "1.1.0-rc.1" "1.0.0-rc.1" "0.9.0-beta" "1.0" "v1.0.0" "01.0.0" "junk" $'1.0.0\n2.0.0'; do
  rc=0
  out="$(bash "$S" 1.0.0 "$bad" 2>/dev/null)" || rc=$?
  [ "$rc" = 2 ] || fail "latest '$bad': expected exit 2, got $rc"
  [ "$out" = latest-not-semver ] || fail "latest '$bad': expected the latest-not-semver marker, got '$out'"
done

# Values in stderr are encoded, so they cannot start a workflow command.
inj=$'a%b\rc\n::stop-commands::x'
err="$(bash "$S" 1.0.0 "$inj" 2>&1 >/dev/null || true)"
[ "$err" = "npm-backport-tag: npm latest 'a%25b%0Dc%0A::stop-commands::x' is not X.Y.Z" ] || fail "latest not encoded: $(printf '%s' "$err" | cat -A)"
err="$(bash "$S" "$inj" 1.0.0 2>&1 >/dev/null || true)"
[ "$err" = "npm-backport-tag: version 'a%25b%0Dc%0A::stop-commands::x' is not X.Y.Z" ] || fail "version not encoded: $(printf '%s' "$err" | cat -A)"
echo "npm-backport-tag: ok"
