#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# Runs the inline dist check of pages-build-app.yml (between the
# BEGIN/END dist-inside-check markers) against these cases.
WF="$ROOT/.github/workflows/pages-build-app.yml"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }
CHECK="$T/dist-inside-check.py"
python3 - "$WF" "$CHECK" <<'PY' || fail "could not extract the dist check from pages-build-app.yml"
import re, sys, textwrap
text = open(sys.argv[1]).read()
block = re.search(r"# BEGIN dist-inside-check\n(.*?)# END dist-inside-check", text, re.S).group(1)
code = re.search(r"python3 -I -c '\n(.*?)\n *' ", block, re.S).group(1)
open(sys.argv[2], "w").write(textwrap.dedent(code) + "\n")
PY

ws="$T/ws"
mkdir -p "$ws/app/dist/assets" "$T/outside"
echo hi > "$ws/app/dist/index.html"
ln -s ../index.html "$ws/app/dist/assets/inner-link.html"
python3 -I "$CHECK" "$ws" "$ws/app/dist" >/dev/null || fail "clean dist should pass"

# A loop inside the workspace is visited once and passes.
ln -s .. "$ws/app/dist/assets/loop"
python3 -I "$CHECK" "$ws" "$ws/app/dist" >/dev/null || fail "inner loop should pass"
rm "$ws/app/dist/assets/loop"

expect_fail() {
  local want="$1"; shift
  local out
  if out="$(python3 -I "$CHECK" "$@" 2>&1)"; then fail "expected failure: $*"; fi
  case "$out" in *"$want"*) ;; *) fail "expected '$want' in: $out" ;; esac
}

expect_fail "not a directory" "$ws" "$ws/app/missing"
ln -s "$T/outside" "$ws/app/escape"
expect_fail "resolves outside" "$ws" "$ws/app/escape"
ln -s "$T/outside/secret" "$ws/app/dist/leak"
expect_fail "symlink that leads outside" "$ws" "$ws/app/dist"
rm "$ws/app/dist/leak"
mkdir -p "$ws/app/dist/deep/er"
ln -s / "$ws/app/dist/deep/er/root"
expect_fail "symlink that leads outside" "$ws" "$ws/app/dist"

echo "dist-inside-check tests passed"
