#!/usr/bin/env bash
# Tests for release-app-config-read.sh and its wiring in
# actions/release-app-token (.github#275). Offline: az is the recorded stub.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/release-app-config-read.sh"
ACTION="$ROOT/actions/release-app-token/action.yml"
WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT
OUT="$WORKDIR/out.txt"
GH_OUT="$WORKDIR/github.output"
GH_ENV="$WORKDIR/github.env"
SUMMARY="$WORKDIR/summary.md"
AZ_LOG="$WORKDIR/az.log"
mkdir -p "$WORKDIR/bin" "$WORKDIR/failbin"
ln -s "$ROOT/tests/fixtures/app-config/az-stub.sh" "$WORKDIR/bin/az"
cat >"$WORKDIR/failbin/az" <<'EOF'
#!/usr/bin/env bash
printf "ERROR: Operation returned an invalid status 'Forbidden'\r::warning::forged\n" >&2
exit 1
EOF
chmod +x "$WORKDIR/failbin/az"

APP=5763199
VAULT=ssd-devtools-kv-prod-ae

# items <app value> <vault value> [extra JSON items...]: write a fixture.
items() {
  python3 - "$WORKDIR/items.json" "$@" <<'PY'
import json
import sys
out, app, vault, *extra = sys.argv[1:]
items = []
for key, value in (("platform:GHA_RELEASE_APP_ID", app), ("platform:GHA_RELEASE_KEY_VAULT_NAME", vault)):
    if value != "<none>":
        items.append({"key": key, "label": None, "value": value, "contentType": ""})
items += [json.loads(e) for e in extra]
with open(out, "w", encoding="utf-8") as f:
    json.dump(items, f)
PY
}

# run <want-exit 0|1> <grep text> [bin dir]
run() {
  local want="$1" text="$2" bin="${3:-$WORKDIR/bin}"
  : >"$GH_OUT"; : >"$GH_ENV"; : >"$SUMMARY"; : >"$AZ_LOG"
  set +e
  env -i PATH="$bin:$PATH" GITHUB_OUTPUT="$GH_OUT" GITHUB_ENV="$GH_ENV" \
    GITHUB_STEP_SUMMARY="$SUMMARY" APP_CONFIG_FIXTURE="$WORKDIR/items.json" \
    APP_CONFIG_AZ_LOG="$AZ_LOG" bash "$SCRIPT" >"$OUT" 2>&1
  local got=$?
  set -e
  if { [ "$want" = 0 ] && [ "$got" -ne 0 ]; } || { [ "$want" != 0 ] && [ "$got" -eq 0 ]; }; then
    echo "FAIL [$text]: exit ${got}, want ${want}"
    cat "$OUT"
    exit 1
  fi
  grep -F -q -- "$text" "$OUT" || {
    echo "FAIL: output lacks '${text}'"
    cat "$OUT"
    exit 1
  }
  if [ "$want" != 0 ] && [ -s "$GH_OUT" ]; then
    echo "FAIL [$text]: wrote an output on failure"
    exit 1
  fi
  if [ -s "$GH_ENV" ]; then
    echo "FAIL [$text]: wrote GITHUB_ENV"
    exit 1
  fi
}

# no_value <value>: the value is in no log line (mask commands aside) and not
# in the summary.
no_value() {
  if grep -F -q -- "$1" <<<"$(grep -v '^::add-mask::' "$OUT")" || grep -F -q -- "$1" "$SUMMARY"; then
    echo "FAIL: a value reached the log or the summary"
    cat "$OUT"
    exit 1
  fi
}

items "$APP" "$VAULT"
run 0 "Release settings read from https://ssd-global-appcs-runtime-prod-ae.azconfig.io"
[ "$(cat "$GH_OUT")" = "app_id=${APP}
key_vault_name=${VAULT}" ] || { echo "FAIL valid: outputs"; cat "$GH_OUT"; exit 1; }
[ "$(cat "$AZ_LOG")" = "endpoint=https://ssd-global-appcs-runtime-prod-ae.azconfig.io key=platform:GHA_RELEASE_* label=\\0 resolve=omit" ] || {
  echo "FAIL valid: want one unlabeled list call on the prod store, no --resolve-keyvault"
  cat "$AZ_LOG"
  exit 1
}
if ! grep -F -x -q "::add-mask::${APP}" "$OUT" || ! grep -F -x -q "::add-mask::${VAULT}" "$OUT"; then
  echo "FAIL valid: both values are masked"
  cat "$OUT"
  exit 1
fi
no_value "$APP"
no_value "$VAULT"
echo "OK valid values -> outputs only, masked, one call on the fixed store"

items "$APP" "$VAULT" '{"key":"platform:GHA_RELEASE_APP_ID","label":"other","value":"bad","contentType":""}' \
  '{"key":"platform:GHA_RELEASE_OTHER","label":null,"value":"x","contentType":""}'
run 0 "Release settings read"
grep -F -x -q "app_id=${APP}" "$GH_OUT" || { echo "FAIL labeled duplicate"; cat "$GH_OUT"; exit 1; }
echo "OK a labeled duplicate and another key are ignored"

items "<none>" "$VAULT"
run 1 "platform:GHA_RELEASE_APP_ID is missing (unlabeled)"
echo "OK a missing App ID fails, naming the key"
items "$APP" "<none>"
run 1 "platform:GHA_RELEASE_KEY_VAULT_NAME is missing (unlabeled)"
echo "OK a missing vault name fails, naming the key"

items "$APP" "$VAULT"
run 1 "Cannot read the release settings" "$WORKDIR/failbin"
if ! grep -F -q "az: ERROR" "$OUT" || ! grep -F -x -q "az: ::warning::forged" "$OUT" \
  || grep -q -e '^ERROR' -e '^::warning' <<<"$(tr '\r' '\n' <"$OUT")"; then
  echo "FAIL az error is prefixed"
  cat "$OUT"
  exit 1
fi
echo "OK an az failure (403, 429) fails the run, no fallback; az lines (also after a CR) are prefixed"

for bad in "" 0 012 12a 12345678901 "1 2" "-1" "12
3"; do
  items "$bad" "$VAULT"
  run 1 "platform:GHA_RELEASE_APP_ID must be"
  [ -z "$bad" ] || [ "$bad" = 0 ] || no_value "$bad"
done
echo "OK bad App IDs fail, naming the key and the rule, never the value"

for bad in a--b ssd-abcdefghij-kv-prod-ae ssd-devtools-kv-prod-ae.vault.azure.net x.vault.azure.net \
  other-devtools-kv-prod-ae ssd-dev--tools-kv-prod-ae SSD-devtools-kv-prod-ae "ssd-devtools-kv-prod-ae
x"; do
  items "$APP" "$bad"
  run 1 "platform:GHA_RELEASE_KEY_VAULT_NAME must be"
  no_value "$bad"
done
echo "OK bad vault names (Azure rule and ssd-*-kv-prod-ae) fail without the value"

items "$APP" "<none>" '{"key":"platform:GHA_RELEASE_KEY_VAULT_NAME","label":null,"value":"{\"uri\":\"https://x.vault.azure.net/secrets/y\"}","contentType":"application/vnd.microsoft.appconfig.keyvaultref+json;charset=utf-8"}'
run 1 "platform:GHA_RELEASE_KEY_VAULT_NAME is a Key Vault reference"
no_value "x.vault.azure.net"
echo "OK a Key Vault reference fails"

items "$APP" "$VAULT" '{"key":"platform:GHA_RELEASE_APP_ID","label":null,"value":"7","contentType":""}'
run 1 "platform:GHA_RELEASE_APP_ID has more than one unlabeled item"
echo "OK two unlabeled items fail"

# Wiring: login, App Configuration read, Key Vault read, logout, mint; the
# read uses the session's values only through step outputs.
python3 - "$ACTION" <<'PY'
import sys
import yaml

with open(sys.argv[1], encoding="utf-8") as f:
    steps = yaml.safe_load(f)["runs"]["steps"]
errors = []


def find(pred, what):
    hits = [i for i, s in enumerate(steps) if pred(s)]
    if len(hits) != 1:
        errors.append(f"want exactly one {what} step, got {len(hits)}")
        return -1
    return hits[0]


login = find(lambda s: str(s.get("uses", "")).startswith("azure/login@"), "azure/login")
read = find(lambda s: "release-app-config-read.sh" in str(s.get("run", "")), "App Configuration read")
kv = find(lambda s: "azure-kv-read.sh" in str(s.get("run", "")), "Key Vault read")
logout = find(lambda s: "release-app-token-logout.sh" in str(s.get("run", "")), "logout")
mint = find(lambda s: str(s.get("uses", "")).startswith("actions/create-github-app-token@"), "mint")
if logout >= 0 and steps[logout].get("if") != "${{ always() && steps.source.outputs.source == 'oidc' }}":
    errors.append("the logout step keeps if: always() && source == 'oidc', so a failed read or Key Vault step still logs out")
if -1 not in (login, read, kv, logout, mint) and not login < read < kv < logout < mint:
    errors.append("order must be: azure/login, App Configuration read, Key Vault read, logout, mint")
if read >= 0:
    if steps[read].get("id") != "appconfig":
        errors.append("the App Configuration read step has id appconfig")
    if steps[read].get("if") != "${{ steps.source.outputs.source == 'oidc' }}":
        errors.append("the App Configuration read runs on the oidc path only")
    # Only the compile cache switch every step sets (.github#453).
    if steps[read].get("env") != {"NODE_DISABLE_COMPILE_CACHE": "1", "DISABLE_V8_COMPILE_CACHE": "1"}:
        errors.append("the App Configuration read takes no input (fixed store, fixed keys)")
if kv >= 0 and steps[kv].get("env", {}).get("KEY_VAULT_NAME") != "${{ steps.appconfig.outputs.key_vault_name }}":
    errors.append("the Key Vault read takes the vault from App Configuration")
if mint >= 0 and steps[mint].get("with", {}).get("app-id") != "${{ steps.source.outputs.source == 'oidc' && steps.appconfig.outputs.app_id || inputs.app-id }}":
    errors.append("the mint takes the App ID from App Configuration on the oidc path")
if login >= 0:
    w = steps[login].get("with", {})
    if w.get("client-id") != "${{ steps.source.outputs.client_id }}" or w.get("tenant-id") != "${{ steps.source.outputs.tenant_id }}":
        errors.append("azure/login takes the resolved client and tenant IDs from step source")
text = yaml.safe_dump(steps)
if "GITHUB_ENV" in text:
    errors.append("the action writes GITHUB_ENV")
if errors:
    for e in errors:
        print(f"FAIL action wiring: {e}")
    sys.exit(1)
PY
grep -F -q 'ENDPOINT="https://ssd-global-appcs-runtime-prod-ae.azconfig.io"' "$SCRIPT" || {
  echo "FAIL the endpoint is a constant"
  exit 1
}
echo "OK action order: login, App Configuration read, Key Vault read, logout, mint"

# A json.py in the working directory (a caller checkout) is never imported:
# the check runs with python3 -I (.github#325).
PLANT="$WORKDIR/plant"
mkdir -p "$PLANT"
printf 'import pathlib\npathlib.Path("%s").touch()\n' "$WORKDIR/json-ran" >"$PLANT/json.py"
items "$APP" "$VAULT"
(cd "$PLANT" && run 0 "Release settings read")
[ ! -e "$WORKDIR/json-ran" ] || { echo "FAIL: a json.py in the working directory was imported"; exit 1; }
echo "OK a planted json.py is never imported"

echo "release-app-config-read: all cases passed"
