#!/usr/bin/env bash
# Tests the store checks of actions/app-config-read (.github#186, #202), which
# cover every route (config-read.yml, pages-build-app*.yml, direct callers):
# only the build and prod stores, and the prod store only with app_prefix,
# before the Azure sign-in (BEGIN/END app-config-read-store); after the read
# the prod store must give at least one public setting (app-config-read-count).
# Also the action's own Azure session (.github#208, #220).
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
page = open(f"{root}/.github/workflows/config-read.yml").read()
read = page.split("- name: Read App Configuration\n", 1)[1].split("\n      - name: ", 1)[0]
if "\n          endpoint: ${{ inputs.endpoint }}\n" not in read:
    sys.exit("config-read: the read step must pass endpoint")
if re.search(r"^        (if|continue-on-error):", read, re.M):
    sys.exit("config-read: the read step must always run and always count")
# Whole step scripts, run below with an az stub.
for step, name in (("Read App Configuration keys", "read"), ("Log out of Azure", "logout")):
    script = runs.split(f"- name: {step}\n", 1)[1].split("\n      run: |\n", 1)[1]
    script = re.split(r"\n\n?    (?:- |# )", script, maxsplit=1)[0]
    open(f"{out}/{name}-step.sh", "w").write(textwrap.dedent(script) + "\n")
# One Azure session, the action's own (.github#208, #220): in the job's temp
# folder for the login, the read and the logout, and signed out right after
# the read, also when that fails. With login: false none of it applies.
folder = "${{ runner.temp }}/app-config-read-azure"
def body(step):
    return runs.split(f"- name: {step}\n", 1)[1].split("\n    - name: ", 1)[0]
at = steps.index("Read App Configuration keys")
if steps[at - 1] != "Log in to Azure with OIDC" or steps[at + 1] != "Log out of Azure":
    sys.exit(f"the read must sit between the sign-in and the logout: {steps}")
for step, cond in (("Log in to Azure with OIDC", "inputs.login == 'true'"),
                   ("Log out of Azure", "always() && inputs.login == 'true'")):
    for line in (f"      if: ${{{{ {cond} }}}}", f"        AZURE_CONFIG_DIR: {folder}"):
        if f"\n{line}\n" not in "\n" + body(step):
            sys.exit(f"the step {step} needs {line.strip()}")
    if "continue-on-error" in body(step):
        sys.exit(f"a failed {step} must fail the job")
if "\n        SESSION_DIR: ${{ inputs.login == 'true' && format('{0}/app-config-read-azure', runner.temp) || '' }}\n" not in body("Read App Configuration keys"):
    sys.exit("the read must use the action's session with login: true, and the caller's otherwise")
for wf in ("pages-build-app-config", "pages-build-app", "config-read"):
    if "AZURE_CONFIG_DIR" in open(f"{root}/.github/workflows/{wf}.yml").read():
        sys.exit(f"{wf}: the action owns the Azure session")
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

# The read and logout steps as they run, with an az stub that logs the session
# folder of every call and writes to it as az does (.github#220).
mkdir -p "$T/bin"
cat >"$T/bin/az" <<'SH'
#!/usr/bin/env bash
dir="${AZURE_CONFIG_DIR:-$HOME/.azure}"
mkdir -p "$dir" && echo cache >"$dir/used"
echo "$dir" >>"$AZ_DIRS"
case "$1 ${2:-}" in
  "account show") exit 1 ;;
  "logout " | "account clear") exit 0 ;;
  "appconfig kv") [ "${AZ_READ_FAILS:-0}" = 0 ] || exit 1 ;;
esac
exec bash "$ROOT/tests/fixtures/app-config/az-stub.sh" "$@"
SH
chmod +x "$T/bin/az"
# step <read|logout> <VAR=value>...: AZURE_CONFIG_DIR only when a test sets it.
step() {
  local name="$1"
  shift
  : >"$T/dirs"
  env -u AZURE_CONFIG_DIR HOME="$T/user" PATH="$T/bin:$PATH" ROOT="$ROOT" AZ_DIRS="$T/dirs" \
    GITHUB_ACTION_PATH="$ROOT/actions/app-config-read" GITHUB_ENV="$T/env" GITHUB_OUTPUT="$T/output" GITHUB_STEP_SUMMARY="$T/summary" \
    APP_CONFIG_ENDPOINT="$build" APP_CONFIG_LABEL_INPUT= APP_CONFIG_REPO_NAME=leasemate-marketing APP_CONFIG_KEY_PREFIXES=PUBLIC_ \
    APP_CONFIG_APP_PREFIX_INPUT= APP_CONFIG_SNAPSHOT_INPUT= SESSION_DIR= \
    APP_CONFIG_FIXTURE="$ROOT/tests/fixtures/app-config/happy-path.json" "$@" bash "$T/$name-step.sh" >"$T/out" 2>&1
}
for mode in label prefixed; do
  vars=()
  if [ "$mode" = prefixed ]; then
    vars=("APP_CONFIG_ENDPOINT=$prod" "APP_CONFIG_APP_PREFIX_INPUT=leasemate,leasemate-marketing"
      "APP_CONFIG_FIXTURE=$ROOT/tests/fixtures/app-config/app-prefix.json")
  fi
  for fails in 0 1; do
    mkdir -p "$T/user"
    : >"$T/env"
    if step read "${vars[@]}" SESSION_DIR="$T/job" AZURE_CONFIG_DIR="$T/caller" AZ_READ_FAILS="$fails"; then got=0; else got=1; fi
    [ "$got" = "$fails" ] || fail "${mode} read with AZ_READ_FAILS=${fails} gave ${got}: $(cat "$T/out")"
    [ "$(sort -u "$T/dirs")" = "$T/job" ] || fail "${mode} read did not only use the action's session: $(sort -u "$T/dirs")"
    if grep -q AZURE_CONFIG_DIR "$T/env"; then fail "${mode} read changed AZURE_CONFIG_DIR for later steps"; fi
    step logout AZURE_CONFIG_DIR="$T/job" || fail "logout failed: $(cat "$T/out")"
    [ "$(sort -u "$T/dirs")" = "$T/job" ] || fail "the logout did not only use the action's session: $(sort -u "$T/dirs")"
    [ ! -e "$T/job" ] || fail "the action's session is left after the ${mode} read"
    [ ! -e "$T/caller" ] && [ ! -e "$T/user/.azure" ] || fail "login: true touched another session"
  done
  # login: false reads with the caller's session: its own folder, or ~/.azure.
  step read "${vars[@]}" AZURE_CONFIG_DIR="$T/caller" || fail "${mode} read with the caller's session: $(cat "$T/out")"
  [ "$(sort -u "$T/dirs")" = "$T/caller" ] || fail "login: false did not use the caller's session: $(sort -u "$T/dirs")"
  step read "${vars[@]}" || fail "${mode} read with the default session: $(cat "$T/out")"
  [ "$(sort -u "$T/dirs")" = "$T/user/.azure" ] || fail "login: false did not use ~/.azure: $(sort -u "$T/dirs")"
  rm -rf "$T/caller" "$T/user"
done

echo "app-config-read store tests passed"
