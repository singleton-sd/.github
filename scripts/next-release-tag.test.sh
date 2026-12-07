#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/next-release-tag.sh"
WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT
OUT="$WORKDIR/out.txt"
ERR="$WORKDIR/err.txt"
# Compare status of <latest v1.x.y commit>...<target>. Most cases release a
# commit that is ahead of the latest tag.
COMPARE=ahead

run() {
  local tags="$1" labels="$2" commit_tags="$3"
  set +e
  TAGS="$tags" LABELS="$labels" COMMIT_TAGS="$commit_tags" LATEST_COMPARE="$COMPARE" \
    bash "$SCRIPT" >"$OUT" 2>"$ERR"
  local got=$?
  set -e
  printf '%s' "$got"
}

expect() {
  local want_code="$1" want_out="$2" tags="$3" labels="$4" commit_tags="$5" label="$6"
  local got
  got="$(run "$tags" "$labels" "$commit_tags")"
  if [ "$got" -ne "$want_code" ]; then
    echo "FAIL ${label}: expected exit ${want_code} got ${got}"
    echo "stdout: $(cat "$OUT")"
    echo "stderr: $(cat "$ERR")"
    exit 1
  fi
  local out
  out="$(cat "$OUT")"
  if [ "$out" != "$want_out" ]; then
    echo "FAIL ${label}: expected stdout '${want_out}' got '${out}'"
    echo "stderr: $(cat "$ERR")"
    exit 1
  fi
  echo "OK ${label}"
}

expect_fail_major() {
  local tags="$1" labels="$2" commit_tags="$3" label="$4"
  local got
  got="$(run "$tags" "$labels" "$commit_tags")"
  if [ "$got" -eq 0 ]; then
    echo "FAIL ${label}: expected non-zero exit"
    cat "$OUT" "$ERR"
    exit 1
  fi
  if ! grep -q "release:major" "$ERR"; then
    echo "FAIL ${label}: stderr should mention release:major"
    cat "$ERR"
    exit 1
  fi
  if ! grep -q "v2" "$ERR"; then
    echo "FAIL ${label}: stderr should mention v2"
    cat "$ERR"
    exit 1
  fi
  echo "OK ${label}"
}

# No tags -> v1.0.0
expect 0 "create v1.0.0" "" "" "" "no tags"

# Patch bump (default)
expect 0 "create v1.0.1" "v1.0.0" "" "" "patch from v1.0.0"
expect 0 "create v1.1.1" $'v1.0.9\nv1.1.0' "" "" "patch from latest minor"
expect 0 "create v1.0.11" $'v1.0.9\nv1.0.10' "" "" "semver sort patch 10 before 9"

# Minor label
expect 0 "create v1.1.0" "v1.0.0" "release:minor" "" "minor from v1.0.0"
expect 0 "create v1.3.0" "v1.2.3" "release:minor" "" "minor resets patch"
expect 0 "create v1.10.0" "v1.9.9" "release:minor" "" "minor 9 to 10"
expect 0 "create v1.0.0" "" "release:minor" "" "minor with no tags still starts at v1.0.0"

# Major label rejected (even with no tags, even with minor)
expect_fail_major "" "release:major" "" "major with no tags"
expect_fail_major "v1.0.0" "release:major" "" "major with existing tag"
expect_fail_major "v1.0.0" "release:minor release:major" "" "major wins over minor"

# Commit already tagged
expect 0 "skip v1.0.0" "v1.0.0" "" "v1.0.0" "commit already tagged"
expect 0 "skip v1.2.3" $'v1.2.3\nv1.2.2' "release:minor" $'v1\nv1.2.3' "already tagged ignores minor label"
expect 0 "create v1.0.1" "v1.0.0" "" "v1" "floating v1 alone is not a version tag"

# Pre-release and odd tags ignored
expect 0 "create v1.0.0" $'v1\nv1.0\nv1.0.0-rc.1\nv1.0.0-alpha.1\nv2.0.0\nv10.0.0\nfoo\nv1.0.0.1\nV1.0.0' "" "" "pre-release and odd tags ignored"
expect 0 "create v1.0.1" $'v1.0.0\nv1.0.1-rc.1\nv1' "" "" "pre-release does not hide real latest"
expect 0 "create v1.0.1" $'refs/tags/v1.0.0\nrefs/tags/v1' "" "" "refs/tags prefix stripped"

# Comma-separated labels
expect 0 "create v1.1.0" "v1.0.0" "bug,release:minor,docs" "" "comma-separated labels"

# Target must be ahead of the latest v1.x.y commit (#30): an older or
# diverged commit never gets a newer version number.
COMPARE=behind
expect 0 "stale v1.0.11" $'v1.0.10\nv1.0.11' "" "" "ancestor of latest tag is not tagged"
expect 0 "stale v1.0.11" $'v1.0.10\nv1.0.11' "release:minor" "" "ancestor with minor label is not tagged"
COMPARE=diverged
expect 0 "stale v1.0.11" $'v1.0.10\nv1.0.11' "" "" "diverged commit is not tagged"
expect 0 "stale v1.0.11" $'v1.0.10\nv1.0.11' "" "v1.0.10" "diverged commit with an old tag is stale, not skip"
COMPARE=behind
expect 0 "stale v1.0.11" $'v1.0.10\nv1.0.11' "" "v1.0.10" "older tagged commit is stale, not skip"
expect 0 "stale v1.0.11" $'v1.0.10\nv1.0.11' "release:major" "" "stale wins over release:major"
COMPARE=""
expect 1 "" $'v1.0.11' "" "" "missing compare status fails loudly"
COMPARE=identical
expect 0 "stale v1.0.11" $'v1.0.11' "" "" "identical but tag list missed it fails closed"
expect 0 "skip v1.0.11" $'v1.0.11' "" "v1.0.11" "already-tagged commit still skips"
COMPARE=""
expect 0 "create v1.0.0" "" "" "" "first release needs no compare"
COMPARE=ahead

# PRINT_LATEST
got="$(TAGS=$'v1.0.9\nv1.0.10\nv1\nv2.0.0' PRINT_LATEST=1 bash "$SCRIPT")"
[ "$got" = "v1.0.10" ] || { echo "FAIL PRINT_LATEST: got '${got}'"; exit 1; }
got="$(TAGS=$'v1\nfoo' PRINT_LATEST=1 bash "$SCRIPT")"
[ -z "$got" ] || { echo "FAIL PRINT_LATEST with no version tags: got '${got}'"; exit 1; }
echo "OK PRINT_LATEST"

echo "next-release-tag: all cases passed"
