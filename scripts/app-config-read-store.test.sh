#!/usr/bin/env bash
# Tests the store checks of actions/app-config-read (.github#186, #202), which
# cover every route (config-read.yml, pages-build-app*.yml, direct callers):
# only the build and prod stores, and the prod store only with app_prefix,
# before the Azure sign-in (BEGIN/END app-config-read-store); after the read
# the prod store must give at least one public setting (app-config-read-count).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

python3 -I - "$ROOT" "$T" <<'PY' || fail "could not read the action or workflows"
import re, sys, textwrap
root, out = sys.argv[1:]
text = open(f"{root}/actions/app-config-read/action.yml").read()
for name in ("store", "count"):
    found = re.findall(rf"# BEGIN app-config-read-{name}\n(.*?)\n *# END app-config-read-{name}", text, re.S)
    if len(found) != 1:
        sys.exit(f"expected one app-config-read-{name} block, found {len(found)}")
    open(f"{out}/{name}.sh", "w").write("set -euo pipefail\n" + textwrap.dedent(found[0]) + "\n")
runs = text.split("\nruns:\n", 1)[1]
steps = re.findall(r"\n    - name: (.+)", runs)
order = [steps.index(s) for s in ("Check App Configuration store", "Guard OIDC-only login",
         "Log in to Azure with OIDC", "Read App Configuration keys", "Check that the prod store gave settings")]
if order != sorted(order):
    sys.exit(f"the store check must come before the sign-in, the settings check after the read: {steps}")
# Both checks see the real values and cannot be skipped or ignored.
for step, last in (("Check App Configuration store", "APP_PREFIX: ${{ inputs.app_prefix }}"),
                   ("Check that the prod store gave settings", "APPLIED: ${{ inputs.endpoint == 'https://ssd-global-appcs-runtime-prod-ae.azconfig.io' && steps.apply.outputs.applied || '' }}")):
    check = runs.split(f"- name: {step}\n", 1)[1].split("\n    - name: ", 1)[0]
    for line in ("STORE_ENDPOINT: ${{ inputs.endpoint }}", last):
        if f"\n        {line}\n" not in check:
            sys.exit(f"the step {step} needs {line}")
    if re.search(r"^      (if|continue-on-error):", check, re.M):
        sys.exit(f"the step {step} must always run and always count")
default = re.search(r'\n  endpoint:\n(?:    .*\n)*?    default: "([^"]+)"', text).group(1)
# Both Pages workflows pass the store, the prefixes and the snapshot on, and
# empty reads the same store as the action's own default.
logouts = []
for wf in ("pages-build-app-config", "pages-build-app"):
    page = open(f"{root}/.github/workflows/{wf}.yml").read()
    for name in ("app_prefix", "app_config_snapshot", "app_config_endpoint"):
        if not re.search(rf'\n      {name}:\n(?:        .*\n)*?        default: ""\n', page):
            sys.exit(f"{wf}: {name} must default to empty")
    read = page.split("- name: Read App Configuration\n", 1)[1].split("\n      - name: ", 1)[0]
    for line in ("endpoint: ${{ inputs.app_config_endpoint || '" + default + "' }}",
                 "key_prefixes: ${{ inputs.app_config_key_prefixes }}",
                 "app_prefix: ${{ inputs.app_prefix }}", "snapshot: ${{ inputs.app_config_snapshot }}"):
        if f"\n          {line}\n" not in read + "\n":
            sys.exit(f"{wf}: the read step must pass {line}")
    # The checks are in the action: a workflow must not ignore its failure.
    if re.search(r"^        (if|continue-on-error):", read, re.M):
        sys.exit(f"{wf}: the read step must always run and always count")
    # A job-only Azure session, removed also when the read fails, and never
    # the runner user's own one.
    config = page.split("\n  config:\n", 1)[1].split("\n  build:\n", 1)[0]
    names = re.findall(r"\n      - name: (.+)", config)
    at = names.index("Read App Configuration")
    if names[at - 1] != "Use a job-only Azure CLI config" or names[at + 1:] != ["Log out of Azure"]:
        sys.exit(f"{wf}: the read must sit between the job-only Azure config and the logout: {names}")
    if "- name: Log out of Azure\n        if: ${{ always() && env.AZURE_CONFIG_DIR != '' }}\n" not in config:
        sys.exit(f"{wf}: the logout must run after a failed read too, and only with the job-only config")
    logouts.append(re.search(r"# BEGIN azure-logout\n(.*?)# END azure-logout", config, re.S).group(1))
page = open(f"{root}/.github/workflows/config-read.yml").read()
read = page.split("- name: Read App Configuration\n", 1)[1].split("\n      - name: ", 1)[0]
if "\n          endpoint: ${{ inputs.endpoint }}\n" not in read:
    sys.exit("config-read: the read step must pass endpoint")
if re.search(r"^        (if|continue-on-error):", read, re.M):
    sys.exit("config-read: the read step must always run and always count")
# config-read.yml (.github#208): the same, but only when it signs in itself:
# with login: false the caller's own session must stay.
names = re.findall(r"\n      - name: (.+)", page)
at = names.index("Read App Configuration")
if names[at - 1] != "Use a job-only Azure CLI config" or names[at + 1] != "Log out of Azure":
    sys.exit(f"config-read: the read must sit between the job-only Azure config and the logout: {names}")
for step in ("Use a job-only Azure CLI config\n        if: ${{ inputs.login }}\n",
             "Log out of Azure\n        if: ${{ always() && inputs.login && env.AZURE_CONFIG_DIR != '' }}\n"):
    if f"- name: {step}" not in page:
        sys.exit(f"config-read: expected the step {step}")
logouts.append(re.search(r"# BEGIN azure-logout\n(.*?)# END azure-logout", page, re.S).group(1))
# The folder is the job's own: the logout deletes it. Its failure must count.
for wf in ("pages-build-app-config", "pages-build-app", "config-read"):
    page = open(f"{root}/.github/workflows/{wf}.yml").read()
    step = page.split("- name: Use a job-only Azure CLI config\n", 1)[1].split("\n\n", 1)[0]
    if '        run: echo "AZURE_CONFIG_DIR=${RUNNER_TEMP}/azure-config" >> "$GITHUB_ENV"' not in step.split("\n"):
        sys.exit(f"{wf}: the Azure config must be a folder in RUNNER_TEMP: {step}")
    logout = page.split("- name: Log out of Azure\n", 1)[1].split("# END azure-logout", 1)[0]
    if "continue-on-error" in step + logout:
        sys.exit(f"{wf}: a failed logout must fail the job")
if len(set(logouts)) != 1:
    sys.exit("the logout differs between the three workflows")
PY

run() { STORE_ENDPOINT="$1" APP_PREFIX="$2" bash "$T/store.sh" >"$T/out" 2>&1; }
build=https://ssd-global-appcs-build-prod-ae.azconfig.io
prod=https://ssd-global-appcs-runtime-prod-ae.azconfig.io

for prefix in '' leasemate; do
  run "$build" "$prefix" || fail "the build store with app_prefix '${prefix}' should pass: $(cat "$T/out")"
done
run "$prod" "leasemate,leasemate-marketing" || fail "the prod store with app_prefix should pass: $(cat "$T/out")"
for prefix in '' ' ' ' , ' $'\n'; do
  if run "$prod" "$prefix"; then fail "the prod store with app_prefix '${prefix}' should fail"; fi
  grep -q 'app_prefix is required' "$T/out" || fail "wrong error for app_prefix '${prefix}': $(cat "$T/out")"
done
run "$build/" "" || fail "the build store with a trailing slash worked before and must pass: $(cat "$T/out")"
for bad in '' "$prod/" "$build//" "$build/kv" "http://ssd-global-appcs-build-prod-ae.azconfig.io" ssd-global-appcs-runtime-prod-ae \
  "https://example.com" "$prod.example.com" "$build"$'\n'"https://example.com" ' '; do
  if run "$bad" leasemate; then fail "'${bad}' should fail"; fi
  grep -q 'must be exactly one of' "$T/out" || fail "wrong error for '${bad}': $(cat "$T/out")"
done

# After the read: the prod store must give at least one public setting.
count() { STORE_ENDPOINT="$1" APPLIED="$2" bash "$T/count.sh" >"$T/out" 2>&1; }
count "$build" '' || fail "the build store with no key should pass as before: $(cat "$T/out")"
for keys in '{"PUBLIC_A":"1"}' '{"GHA_B":"2","NEXT_PUBLIC_A":""}'; do
  count "$prod" "$keys" || fail "the prod store with ${keys} should pass: $(cat "$T/out")"
done
for keys in '' '{}' '{"GHA_B":"2"}'; do
  if count "$prod" "$keys"; then fail "the prod store with '${keys}' should fail"; fi
  grep -q 'gave no public setting' "$T/out" || fail "wrong error for '${keys}': $(cat "$T/out")"
done
if FORCE_COLOR=1 count "$prod" '{}'; then fail "colour output must not hide an empty result"; fi
FORCE_COLOR=1 count "$prod" '{"PUBLIC_A":"1"}' || fail "colour output must not fail a good result: $(cat "$T/out")"
if count "$prod" 'not json'; then fail "an unreadable result should fail"; fi

echo "app-config-read store tests passed"
