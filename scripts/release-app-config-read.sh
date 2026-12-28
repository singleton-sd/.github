#!/usr/bin/env bash
# Read the singleton-release settings from Azure App Configuration over the
# azure/login session of actions/release-app-token (.github#275). Runs after
# the login and before the Key Vault read, in the same session.
#   platform:GHA_RELEASE_APP_ID          -> output app_id
#   platform:GHA_RELEASE_KEY_VAULT_NAME  -> output key_vault_name
# One list call on the fixed prod store, unlabeled keys only, never
# --resolve-keyvault. Each value is checked before use; a missing or bad value
# fails the run, naming the key and the rule, never the value. Values are
# masked and written to GITHUB_OUTPUT only (never GITHUB_ENV, never a log).
set -euo pipefail

ENDPOINT="https://ssd-global-appcs-runtime-prod-ae.azconfig.io"

fail() {
  # Workflow command data: encode %, CR and LF (.github#197).
  local msg="${1//'%'/%25}"
  msg="${msg//$'\r'/%0D}"
  msg="${msg//$'\n'/%0A}"
  echo "::error::${msg}" >&2
  exit 1
}

[ -n "${GITHUB_OUTPUT:-}" ] || fail "GITHUB_OUTPUT is not set."

WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

set +e
az appconfig kv list --endpoint "$ENDPOINT" --auth-mode login \
  --key 'platform:GHA_RELEASE_*' --label '\0' --all --output json \
  >"$WORKDIR/items.json" 2>"$WORKDIR/az.err"
rc=$?
set -e
if [ "$rc" -ne 0 ]; then
  # Prefixed so no az line can start a workflow command. The runner also
  # ends a line at a lone CR, so CR becomes LF first.
  tr '\r' '\n' <"$WORKDIR/az.err" | sed 's/^/az: /' >&2
  fail "Cannot read the release settings from ${ENDPOINT} (az exit ${rc}). The release identity needs App Configuration Data Reader on that store (engineering#578)."
fi

# The check prints only key names and rules, never a value.
if ! msg="$(python3 -I - "$WORKDIR/items.json" "$WORKDIR/values" 2>&1 <<'PY'
import json
import re
import sys

KEYS = (
    ("platform:GHA_RELEASE_APP_ID", re.compile(r"[1-9][0-9]{0,9}"), "a number from 1 to 10 digits, not starting with 0"),
    ("platform:GHA_RELEASE_KEY_VAULT_NAME", re.compile(r"ssd-[a-z0-9]+-kv-prod-ae"), "a Key Vault name matching ssd-<name>-kv-prod-ae"),
)
AZURE_VAULT = re.compile(r"[A-Za-z][A-Za-z0-9-]{1,22}[A-Za-z0-9]")


def die(msg):
    print(msg)
    sys.exit(1)


try:
    with open(sys.argv[1], encoding="utf-8") as f:
        items = json.load(f)
except (OSError, ValueError):
    die("The App Configuration answer is not JSON.")
if not isinstance(items, list):
    die("The App Configuration answer is not a list.")

values = []
for key, pattern, rule in KEYS:
    found = [
        i for i in items
        if isinstance(i, dict) and i.get("key") == key and i.get("label") in (None, "")
    ]
    if not found:
        die(f"{key} is missing (unlabeled) in the store. It is written by engineering#578.")
    if len(found) > 1:
        die(f"{key} has more than one unlabeled item.")
    item = found[0]
    content_type = str(item.get("contentType") or item.get("content_type") or "")
    if "keyvaultref" in content_type.lower():
        die(f"{key} is a Key Vault reference; it must be a plain value.")
    value = item.get("value")
    if not isinstance(value, str) or "\r" in value or "\n" in value:
        die(f"{key} must be a single-line string.")
    if not pattern.fullmatch(value):
        die(f"{key} must be {rule}.")
    if key.endswith("KEY_VAULT_NAME") and (not AZURE_VAULT.fullmatch(value) or "--" in value):
        die(f"{key} must be a valid Key Vault name (3-24 letters, digits or -, starting with a letter, no --).")
    values.append(value)

with open(sys.argv[2], "w", encoding="utf-8") as f:
    f.write("\n".join(values) + "\n")
PY
)"; then
  fail "${msg}"
fi

{ read -r app_id; read -r key_vault_name; } <"$WORKDIR/values"
# Public values, masked anyway so later step logs show names only.
echo "::add-mask::${app_id}"
echo "::add-mask::${key_vault_name}"
{
  echo "app_id=${app_id}"
  echo "key_vault_name=${key_vault_name}"
} >>"$GITHUB_OUTPUT"
echo "Release settings read from ${ENDPOINT}: platform:GHA_RELEASE_APP_ID, platform:GHA_RELEASE_KEY_VAULT_NAME."
