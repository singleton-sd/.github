#!/usr/bin/env bash
# Tests the key prefix allowlist of actions/app-config-read (BEGIN/END
# app-config-read-prefixes, .github#167): it is the composite's first step,
# before the OIDC guard and the Azure sign-in, so it covers config-read.yml,
# pages-build-app*.yml and direct callers. Same rule and error format as
# pages-build-app-config.yml (.github#161).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ACTION="$ROOT/actions/app-config-read/action.yml"
WF="$ROOT/.github/workflows/config-read.yml"
PAGES="$ROOT/.github/workflows/pages-build-app-config.yml"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

python3 -I - "$ACTION" "$WF" "$PAGES" "$T" "$ROOT/scripts/app-config-read-prefixes.sh" <<'PY' || fail "could not read the action or workflows"
import re, sys, textwrap
action, wf, pages, out, script = (open(sys.argv[1]).read(), open(sys.argv[2]).read(), open(sys.argv[3]).read(), sys.argv[4], open(sys.argv[5]).read())
found = re.findall(r"# BEGIN app-config-read-prefixes\n(.*?)\n *# END app-config-read-prefixes", script, re.S)
if len(found) != 1:
    sys.exit(f"expected one app-config-read-prefixes block, found {len(found)}")
block = textwrap.dedent(found[0])
open(f"{out}/check.sh", "w").write("set -euo pipefail\n" + block + "\n")
# The same allowlist as the #161 check.
ours = re.search(r"^allowed='([^']*)'$", block, re.M)
theirs = re.search(r"^ *allowed='([^']*)'$", pages, re.M)
if not ours or not theirs or ours.group(1) != theirs.group(1):
    sys.exit("the allowlist differs from pages-build-app-config.yml's")
# Order: the check is the first step, before the guard and the sign-in.
steps = re.findall(r"\n    - name: (.+)", action.split("\nruns:\n", 1)[1])
if not steps or steps[0] != "Check key prefixes":
    sys.exit(f"Check key prefixes must be the first step, got {steps[:2]}")
m = re.search(r"\n  key_prefixes:\n(?:    .*\n)*?    default: \"([^\"]*)\"", action)
w = re.search(r"\n      key_prefixes:\n(?:        .*\n)*?        default: \"([^\"]*)\"", wf)
if not m or not w:
    sys.exit("no key_prefixes default")
open(f"{out}/defaults", "w").write(m.group(1) + "\n" + w.group(1) + "\n")
PY

run() { KEY_PREFIXES="$1" bash "$T/check.sh" >"$T/out" 2>&1; }

while read -r default; do
  [ "$default" = "PUBLIC_,NEXT_PUBLIC_,GHA_" ] || fail "unexpected default '${default}'"
  run "$default" || fail "the default list must pass: $(cat "$T/out")"
done < "$T/defaults"
# What today's callers pass (leasemate-marketing preview.yml: GHA_;
# pages-build-app*.yml: lists their own #161 checks already allow).
for good in GHA_ PUBLIC_ NEXT_PUBLIC_ 'VITE_PUBLIC_, GHA_' ' PUBLIC_ ,' '' ' , '; do
  run "$good" || fail "'${good}' should pass: $(cat "$T/out")"
done
for bad in A AZURE_ 'PUBLIC_,A' GHA PUBLIC public_ '_PUBLIC_' 'GHA_X_' 'PUBLIC_X' 'NEXT_PUBLIC_*' '*' 'PUBLIC_;id' 'leasemate:'; do
  if run "$bad"; then fail "'${bad}' should fail"; fi
  grep -q "^::error::key_prefixes entry '.*' is not allowed. Only PUBLIC_, <NAME>_PUBLIC_ and GHA_ may be read (.github#167)." "$T/out" \
    || fail "no error for '${bad}': $(cat "$T/out")"
done
# Every line is checked, as app-config-list.sh reads every line.
for bad in $'PUBLIC_\nA' $'GHA_\nAZURE_' $'PUBLIC_,\n A'; do
  if run "$bad"; then fail "a second line '${bad}' should fail"; fi
  grep -q 'is not allowed' "$T/out" || fail "no error for a second line: $(cat "$T/out")"
done
# A CR or % in a rejected entry is escaped: no second workflow command.
if run $'A\r::stop-commands::x%'; then fail "a CR entry should fail"; fi
grep -q "entry 'A%0D::stop-commands::x%25' is not allowed" "$T/out" || fail "the entry is not escaped: $(cat -v "$T/out")"
[ "$(grep -c $'\r' "$T/out" || true)" = 0 ] || fail "a raw CR reached the log"
run $'PUBLIC_\nGHA_' || fail "allowed prefixes on two lines should pass: $(cat "$T/out")"

echo "app-config-read prefix tests passed"
