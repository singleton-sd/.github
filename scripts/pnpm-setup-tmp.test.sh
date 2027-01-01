#!/usr/bin/env bash
# Tests scripts/pnpm-setup-tmp.sh and the inline copies in Pages workflows
# that cannot reach it (.github#474).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/pnpm-setup-tmp.sh"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

extract() {
  python3 -I - "$1" <<'PY'
import re, sys, textwrap
text = open(sys.argv[1]).read()
found = re.findall(r"# BEGIN pnpm-setup-tmp\n(.*?)\n *# END pnpm-setup-tmp", text, re.S)
if len(found) != 1:
    sys.exit(f"{sys.argv[1]}: expected one pnpm-setup-tmp block, found {len(found)}")
print(textwrap.dedent(found[0]), end="")
PY
}

want="$(extract "$SCRIPT")"
[ -n "$want" ] || fail "the script has no pnpm-setup-tmp block"
for file in \
  "$ROOT/.github/workflows/pages-build.yml" \
  "$ROOT/.github/workflows/pages-build-app-config.yml" \
  "$ROOT/.github/workflows/pages-visual.yml"; do
  got="$(extract "$file")"
  [ "$got" = "$want" ] || fail "inline copy in ${file#"$ROOT"/} differs from scripts/pnpm-setup-tmp.sh"
done

export RUNNER_TEMP="$T/runner-temp"
mkdir -p "$RUNNER_TEMP"
# A leftover from an earlier job must not survive.
mkdir -p "$RUNNER_TEMP/pnpm-setup-tmp/stale"
echo leftover >"$RUNNER_TEMP/pnpm-setup-tmp/stale/x"
echo not-empty >"$RUNNER_TEMP/pnpm-setup-tmp/package.json"

bash "$SCRIPT" || fail "the script failed"

dir="$RUNNER_TEMP/pnpm-setup-tmp"
[ -d "$dir" ] || fail "TMPDIR was not created"
[ ! -e "$dir/stale" ] || fail "a leftover file survived"
[ "$(cat "$dir/package.json")" = '{}' ] || fail "package.json is not an empty object: $(cat "$dir/package.json")"
[ "$(cat "$dir/pnpm-workspace.yaml")" = 'packages: []' ] || fail "pnpm-workspace.yaml is not empty: $(cat "$dir/pnpm-workspace.yaml")"
[ "$(find "$dir" -mindepth 1 -printf '%P\n' | sort | paste -sd' ')" = "package.json pnpm-workspace.yaml" ] || fail "TMPDIR must hold only the two stop files: $(ls -A "$dir")"

# The inline copy does the same.
rm -rf "$dir"
mkdir -p "$RUNNER_TEMP"
# shellcheck disable=SC1091
eval "$want"
[ "$(cat "$dir/package.json")" = '{}' ] || fail "the inline copy's package.json is not an empty object"
[ "$(cat "$dir/pnpm-workspace.yaml")" = 'packages: []' ] || fail "the inline copy's workspace file is not empty"

echo "pnpm-setup-tmp: all cases passed"
