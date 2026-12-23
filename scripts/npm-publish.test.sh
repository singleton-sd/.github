#!/usr/bin/env bash
# Tests for npm-publish.sh with a stubbed npm (.github#151): input checks,
# encoded error lines, and the unchanged publish path for valid inputs.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/npm-publish.sh"
WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

BIN="$WORKDIR/bin"
PKG="$WORKDIR/pkg"
LOG="$WORKDIR/npm.log"
OUT="$WORKDIR/out.txt"
GH_OUT="$WORKDIR/github.output"
mkdir -p "$BIN" "$PKG"
printf '{"name":"@acme/demo","version":"1.0.0"}\n' >"$PKG/package.json"

# Fake npm: logs every call (one line, args joined by |), answers config get
# registry, says the version is not published yet, packs a real tarball.
cat >"$BIN/npm" <<'NPM'
#!/usr/bin/env bash
set -euo pipefail
(IFS='|'; printf '%s\n' "$*") >>"$NPM_LOG"
case "${1:-}" in
  config) echo "https://registry.npmjs.org/" ;;
  view) exit 1 ;;
  pack)
    dest=""
    while [ $# -gt 0 ]; do
      if [ "$1" = --pack-destination ]; then dest="$2"; shift; fi
      shift
    done
    stage="$(mktemp -d)"
    mkdir -p "$stage/package"
    cp package.json "$stage/package/"
    tar -czf "$dest/acme-demo-1.0.0.tgz" -C "$stage" package
    rm -rf "$stage"
    echo '[{"filename":"acme-demo-1.0.0.tgz"}]'
    ;;
  publish) echo "+ @acme/demo@1.0.0" ;;
  *) echo "unexpected npm call: $*" >&2; exit 9 ;;
esac
NPM
chmod +x "$BIN/npm"

# run_publish <VAR=value...>: runs the script; sets $got to its exit code.
run_publish() {
  : >"$LOG"
  : >"$GH_OUT"
  set +e
  env -i PATH="$BIN:$PATH" NPM_LOG="$LOG" GITHUB_OUTPUT="$GH_OUT" \
    NAME=@acme/demo VERSION=1.0.0 PACKAGE_DIR_RESOLVED="$PKG" \
    "$@" bash "$SCRIPT" >"$OUT" 2>&1
  got=$?
  set -e
}

# expect_fail <label> <text> <VAR=value...>: fails with exactly one
# ::error:: line containing text, no other workflow-command line, and npm
# never called.
expect_fail() {
  local label="$1" text="$2"
  shift 2
  run_publish "$@"
  if [ "$got" -eq 0 ]; then
    echo "FAIL ${label}: exited 0, want a failure"
    cat "$OUT"
    exit 1
  fi
  local commands errors
  commands="$(grep -c '^::' "$OUT" || true)"
  errors="$(grep -c '^::error::' "$OUT" || true)"
  if [ "$commands" != 1 ] || [ "$errors" != 1 ]; then
    echo "FAIL ${label}: want exactly one ::error:: line and no other command line, got:"
    cat "$OUT"
    exit 1
  fi
  if ! grep -F -q -- "$text" "$OUT"; then
    echo "FAIL ${label}: output lacks '${text}'"
    cat "$OUT"
    exit 1
  fi
  if [ -s "$LOG" ]; then
    echo "FAIL ${label}: npm was called before the input check"
    cat "$LOG"
    exit 1
  fi
  if grep -F -q "forged" "$OUT"; then
    echo "FAIL ${label}: the refused value was echoed"
    cat "$OUT"
    exit 1
  fi
  if [ -s "$GH_OUT" ]; then
    echo "FAIL ${label}: wrote outputs on failure"
    cat "$GH_OUT"
    exit 1
  fi
}

NL=$'\n'
CR=$'\r'
FORGED="::warning::forged"

# Control characters in each input: refused, value not echoed.
for var in ACCESS TAG DRY_RUN REGISTRY_CHECK; do
  case "$var" in
    ACCESS) base=public; label=access ;;
    TAG) base=latest; label=tag ;;
    DRY_RUN) base=true; label=dry_run ;;
    REGISTRY_CHECK) base=true; label=registry_check ;;
  esac
  expect_fail "$var newline" "${label} contains a control or non-ASCII character" "${var}=${base}${NL}${FORGED}"
  expect_fail "$var CR" "${label} contains a control or non-ASCII character" "${var}=${base}${CR}${FORGED}"
  expect_fail "$var tab" "${label} contains a control or non-ASCII character" "${var}=${base}	x"
  expect_fail "$var NEL" "${label} contains a control or non-ASCII character" "${var}=${base}"$'\xc2\x85'"${FORGED}"
  expect_fail "$var non-ASCII" "${label} contains a control or non-ASCII character" "${var}=${base}é"
  echo "OK ${label} with a control or non-ASCII character fails with one error line, value not echoed"
done

# Error messages that echo a value are encoded (% here; CR/LF never reach
# them, refused above).
expect_fail "access percent" "Got: 100%25" ACCESS=100%
expect_fail "dry_run percent" "Got: yes%25" DRY_RUN=yes%
expect_fail "registry_check percent" "Got: no%25" REGISTRY_CHECK=no%
echo "OK % in an echoed value is encoded"

# fail() itself: %, CR and LF are encoded so the message stays one line
# (check_printable stops CR/LF before any fail call that echoes a value).
FAIL_FN="$WORKDIR/fail.sh"
sed -n '/^fail()/,/^}/p' "$SCRIPT" >"$FAIL_FN"
[ -s "$FAIL_FN" ] || { echo "FAIL fail(): function not found in ${SCRIPT}"; exit 1; }
set +e
fail_out="$(bash -c 'source "$1"; fail "$2"' _ "$FAIL_FN" $'a\nb\r%' 2>&1)"
fail_got=$?
set -e
if [ "$fail_got" -eq 0 ] || [ "$fail_out" != '::error::a%0Ab%0D%25' ]; then
  echo "FAIL fail(): exit ${fail_got}, output:"
  printf '%s\n' "$fail_out"
  exit 1
fi
echo "OK fail() encodes %, CR and LF on one line"

# Tags npm refuses (SemVer versions and ranges, in any semver 7: x.1 and
# 1.x.0 are ranges before 7.8.4) and malformed tags.
for tag in 1.2.3 1 v1 vv2 1.x x X x.x 1.2.x v1.2.3-beta.1 0 1.2.3-rc.1 1.2.3-0 1.2.3-rc-1.x 1.2.3-0a 1.2.x-rc x.x.x-beta 1.x.x-rc vv1.2 vv1.x.x-rc x.1 1.x.0 x.x.1 vx.2 1.x.0-rc; do
  expect_fail "semver tag ${tag}" "must not be a SemVer version or range" "TAG=${tag}"
done
echo "OK SemVer-shaped tags fail before npm"
for tag in '*' ' latest' 'latest ' 'a b' '>=1' '^1' '~1' 'next/1' '-next' '.next' 'a+b'; do
  expect_fail "malformed tag '${tag}'" "tag must be an npm dist-tag" "TAG=${tag}"
done
expect_fail "malformed tag 'beta%'" "Got: beta%25" "TAG=beta%"
grep -F -q "tag must be an npm dist-tag" "$OUT" || { echo "FAIL malformed tag 'beta%': wrong check fired"; cat "$OUT"; exit 1; }
echo "OK malformed tags fail before npm"

# Valid inputs: unchanged publish path.
for tag in latest next beta canary pr-12 rc.1 x-beta vnext V1 latest_2 v2-legacy 2024-q4 1beta x.beta 01 1.2-beta 1.2.3-01 1.2.3-rc..1 1.2.3-rc. 1.2.3-. 1.x-rc x-rc vv1.2.3; do
  run_publish "TAG=${tag}" DRY_RUN=true
  if [ "$got" -ne 0 ]; then
    echo "FAIL valid tag ${tag}: exit ${got}"
    cat "$OUT"
    exit 1
  fi
  if ! grep -E -q "^publish\|.*/acme-demo-1\.0\.0\.tgz\|--access\|public\|--tag\|${tag//./\\.}\|--ignore-scripts\|--provenance\|--dry-run$" "$LOG"; then
    echo "FAIL valid tag ${tag}: unexpected npm publish call"
    cat "$LOG"
    exit 1
  fi
done
echo "OK valid tags reach npm publish unchanged"

run_publish
if [ "$got" -ne 0 ]; then
  echo "FAIL defaults: exit ${got}"
  cat "$OUT"
  exit 1
fi
grep -E -q '^publish\|.*\|--access\|public\|--tag\|latest\|--ignore-scripts\|--provenance$' "$LOG" || {
  echo "FAIL defaults: unexpected npm publish call"
  cat "$LOG"
  exit 1
}
for line in published=true version=1.0.0 tarball=acme-demo-1.0.0.tgz skip=false name=@acme/demo reason=published; do
  grep -F -x -q "$line" "$GH_OUT" || {
    echo "FAIL defaults: outputs lack ${line}"
    cat "$GH_OUT"
    exit 1
  }
done
if grep -q '^::' "$OUT"; then
  echo "FAIL defaults: printed a workflow command"
  cat "$OUT"
  exit 1
fi
echo "OK defaults publish with access public, tag latest and provenance"

run_publish ACCESS=restricted REGISTRY_CHECK=false TAG=next
[ "$got" -eq 0 ] || { echo "FAIL restricted: exit ${got}"; cat "$OUT"; exit 1; }
grep -E -q '^publish\|.*\|--access\|restricted\|--tag\|next\|--ignore-scripts\|--provenance$' "$LOG" || {
  echo "FAIL restricted: unexpected npm publish call"
  cat "$LOG"
  exit 1
}
if grep -q '^view' "$LOG"; then
  echo "FAIL restricted: registry_check=false still ran npm view"
  exit 1
fi
echo "OK access restricted and registry_check false"

echo "npm-publish: all cases passed"
