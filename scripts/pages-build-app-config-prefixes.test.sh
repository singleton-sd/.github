#!/usr/bin/env bash
# Tests the key prefix allowlist of pages-build-app-config.yml (BEGIN/END
# pages-build-app-config-prefixes, .github#161): it runs before the Azure
# sign-in and accepts only PUBLIC_, <NAME>_PUBLIC_ and GHA_.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WF="$ROOT/.github/workflows/pages-build-app-config.yml"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

python3 -I - "$WF" "$T/check.sh" "$T/default" <<'PY' || fail "could not read the workflow"
import re, sys, textwrap
text = open(sys.argv[1]).read()
found = re.findall(r"# BEGIN pages-build-app-config-prefixes\n(.*?)\n *# END pages-build-app-config-prefixes", text, re.S)
if len(found) != 1:
    sys.exit(f"expected one pages-build-app-config-prefixes block, found {len(found)}")
open(sys.argv[2], "w").write("set -euo pipefail\n" + textwrap.dedent(found[0]) + "\n")
m = re.search(r"\n      app_config_key_prefixes:\n(?:        .*\n)*?        default: \"([^\"]*)\"", text)
if not m:
    sys.exit("no default for app_config_key_prefixes")
open(sys.argv[3], "w").write(m.group(1))
# Order: the check is the config job's first step, before the read and login.
config = text.split("\n  config:\n", 1)[1].split("\n  build:\n", 1)[0]
steps = re.findall(r"\n      - name: (.+)", config)
if not steps or steps[0] != "Check key prefixes":
    sys.exit(f"Check key prefixes must be the config job's first step, got {steps[:2]}")
PY

run() { KEY_PREFIXES="$1" bash "$T/check.sh" >"$T/out" 2>&1; }

default="$(cat "$T/default")"
[ "$default" = "PUBLIC_,NEXT_PUBLIC_,GHA_" ] || fail "unexpected default '${default}'"
run "$default" || fail "the default list must pass: $(cat "$T/out")"
for good in PUBLIC_ NEXT_PUBLIC_ GHA_ 'VITE_PUBLIC_, GHA_' ' PUBLIC_ ,' '' ' , '; do
  run "$good" || fail "'${good}' should pass: $(cat "$T/out")"
done
for bad in A AZURE_ 'PUBLIC_,A' GHA PUBLIC public_ '_PUBLIC_' 'GHA_X_' 'PUBLIC_X' 'NEXT_PUBLIC_*' '*' 'PUBLIC_;id'; do
  if run "$bad"; then fail "'${bad}' should fail"; fi
  grep -q 'is not allowed' "$T/out" || fail "no error for '${bad}': $(cat "$T/out")"
done
# Every line is checked, as app-config-list.sh reads every line.
for bad in $'PUBLIC_\nA' $'GHA_\nAZURE_' $'PUBLIC_,\n A'; do
  if run "$bad"; then fail "a second line '${bad}' should fail"; fi
  grep -q 'is not allowed' "$T/out" || fail "no error for a second line: $(cat "$T/out")"
done
# A CR or % in a rejected entry is escaped: no second workflow command.
if run $'A\r::stop-commands::x%'; then fail "a CR entry should fail"; fi
grep -q "entry 'A%0D::stop-commands::x%25' is not allowed" "$T/out" || fail "the entry is not escaped: $(cat -v "$T/out")"
run $'PUBLIC_\nGHA_' || fail "allowed prefixes on two lines should pass: $(cat "$T/out")"

echo "pages-build-app-config prefix tests passed"
