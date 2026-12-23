#!/usr/bin/env bash
# Tests the store check of pages-build-app-config.yml (BEGIN/END
# pages-build-app-config-store, .github#186): only the build and prod stores,
# and the prod store only with app_prefix, before the Azure sign-in; and its
# count check after the read: the prod store must give at least one public setting.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WF="$ROOT/.github/workflows/pages-build-app-config.yml"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

python3 -I - "$WF" "$ROOT/actions/app-config-read/action.yml" "$T/check.sh" "$T/count.sh" <<'PY' || fail "could not read the workflow"
import re, sys, textwrap
text = open(sys.argv[1]).read()
for name, out in (("store", sys.argv[3]), ("count", sys.argv[4])):
    found = re.findall(rf"# BEGIN pages-build-app-config-{name}\n(.*?)\n *# END pages-build-app-config-{name}", text, re.S)
    if len(found) != 1:
        sys.exit(f"expected one pages-build-app-config-{name} block, found {len(found)}")
    open(out, "w").write("set -euo pipefail\n" + textwrap.dedent(found[0]) + "\n")
config = text.split("\n  config:\n", 1)[1].split("\n  build:\n", 1)[0]
steps = re.findall(r"\n      - name: (.+)", config)
if steps[1] != "Check App Configuration store":
    sys.exit(f"Check App Configuration store must be the config job's second step, got {steps[:3]}")
# Both checks see the real values and cannot be skipped or ignored.
for step, last in (("Check App Configuration store", "APP_PREFIX: ${{ inputs.app_prefix }}"),
                   ("Check that the prod store gave settings", "APPLIED: ${{ steps.read.outputs.applied }}")):
    check = config.split(f"- name: {step}\n", 1)[1].split("\n      - name: ", 1)[0]
    for line in ("STORE_ENDPOINT: ${{ inputs.app_config_endpoint }}", last):
        if f"\n          {line}\n" not in check:
            sys.exit(f"the step {step} needs {line}")
    if re.search(r"^        (if|continue-on-error):", check, re.M):
        sys.exit(f"the step {step} must always run and always count")
if steps.index("Check that the prod store gave settings") < steps.index("Read App Configuration"):
    sys.exit("the settings check must come after the read")
read = config.split("- name: Read App Configuration\n", 1)[1].split("\n      - name: ", 1)[0]
if "\n          app_prefix: ${{ inputs.app_prefix }}\n" not in read:
    sys.exit("the read step must pass app_prefix")
if not re.search(r'\n      app_config_endpoint:\n(?:        .*\n)*?        default: ""\n', text):
    sys.exit("app_config_endpoint must default to empty")
# Empty must read the same store as the action's own default.
default = re.search(r'\n  endpoint:\n(?:    .*\n)*?    default: "([^"]+)"', open(sys.argv[2]).read()).group(1)
want = "endpoint: ${{ inputs.app_config_endpoint || '" + default + "' }}"
if want not in read:
    sys.exit(f"the read step must pass {want}")
PY

run() { STORE_ENDPOINT="$1" APP_PREFIX="$2" bash "$T/check.sh" >"$T/out" 2>&1; }
build=https://ssd-global-appcs-build-prod-ae.azconfig.io
prod=https://ssd-global-appcs-runtime-prod-ae.azconfig.io

for store in '' "$build"; do
  for prefix in '' leasemate; do
    run "$store" "$prefix" || fail "'${store}' with app_prefix '${prefix}' should pass: $(cat "$T/out")"
  done
done
run "$prod" "leasemate,leasemate-marketing" || fail "the prod store with app_prefix should pass: $(cat "$T/out")"
for prefix in '' ' ' ' , ' $'\n'; do
  if run "$prod" "$prefix"; then fail "the prod store with app_prefix '${prefix}' should fail"; fi
  grep -q 'app_prefix is required' "$T/out" || fail "wrong error for app_prefix '${prefix}': $(cat "$T/out")"
done
for bad in "$prod/" "http://ssd-global-appcs-build-prod-ae.azconfig.io" ssd-global-appcs-runtime-prod-ae \
  "https://example.com" "$prod.example.com" "$build"$'\n'"https://example.com" ' '; do
  if run "$bad" leasemate; then fail "'${bad}' should fail"; fi
  grep -q 'must be empty or exactly one of' "$T/out" || fail "wrong error for '${bad}': $(cat "$T/out")"
done

# After the read: the prod store must give at least one public setting.
count() { STORE_ENDPOINT="$1" APPLIED="$2" bash "$T/count.sh" >"$T/out" 2>&1; }
for store in '' "$build"; do
  count "$store" '{}' || fail "'${store}' with no key should pass as before: $(cat "$T/out")"
done
for keys in '{"PUBLIC_A":"1"}' '{"GHA_B":"2","NEXT_PUBLIC_A":""}'; do
  count "$prod" "$keys" || fail "the prod store with ${keys} should pass: $(cat "$T/out")"
done
for keys in '' '{}' '{"GHA_B":"2"}'; do
  if count "$prod" "$keys"; then fail "the prod store with '${keys}' should fail"; fi
  grep -q 'has no public setting for this site' "$T/out" || fail "wrong error for '${keys}': $(cat "$T/out")"
done
if FORCE_COLOR=1 count "$prod" '{}'; then fail "colour output must not hide an empty result"; fi
FORCE_COLOR=1 count "$prod" '{"PUBLIC_A":"1"}' || fail "colour output must not fail a good result: $(cat "$T/out")"
if count "$prod" 'not json'; then fail "an unreadable result should fail"; fi

echo "pages-build-app-config store tests passed"
