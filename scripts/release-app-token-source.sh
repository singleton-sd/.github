#!/usr/bin/env bash
# Pick where actions/release-app-token gets the singleton-release App key
# (.github#110, .github#275):
#   oidc        the default: read it from Key Vault over GitHub OIDC
#               (main-only federated credential). The App ID and the vault
#               come from App Configuration (release-app-config-read.sh). The
#               client and tenant IDs are the constants below unless an input
#               is set. A passed private key is ignored.
#   repo-secret no Azure input set, a private key passed and app-id passed:
#               use that key and that App ID (transition fallback for direct
#               callers, unchanged from .github#110).
# app-id and key-vault-name are deprecated: on the oidc path they are ignored
# with a warning. Writes source, client_id and tenant_id to GITHUB_OUTPUT.
# Logs which path it took and input names, never a value.
set -euo pipefail

fail() {
  # Workflow command data: encode %, CR and LF so an input quoted in the
  # message cannot end it or start another command (.github#197).
  local msg="${1//'%'/%25}"
  msg="${msg//$'\r'/%0D}"
  msg="${msg//$'\n'/%0A}"
  echo "::error::${msg}" >&2
  exit 1
}

trim() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

# ssd-gha-release-oidc (.github#110) and the org tenant (as app-config-read).
DEFAULT_CLIENT_ID="72b3e9de-7266-4b35-9ed9-06cbfb527f67"
DEFAULT_TENANT_ID="9a0e57d7-e58e-4e8b-814d-037cd7d9015c"
uuid_re='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'

[ -n "${GITHUB_OUTPUT:-}" ] || fail "GITHUB_OUTPUT is not set."

app_id="$(trim "${APP_ID:-}")"
client_id="$(trim "${AZURE_CLIENT_ID_IN:-}")"
tenant_id="$(trim "${AZURE_TENANT_ID_IN:-}")"
key_vault_name="$(trim "${KEY_VAULT_NAME_IN:-}")"

if [ -z "${client_id}${tenant_id}${key_vault_name}" ] && [ "${HAS_PRIVATE_KEY:-}" = true ] && [ -n "$app_id" ]; then
  echo "::warning::Key source: the RELEASE_APP_PRIVATE_KEY repo secret (transition fallback). Drop private-key and app-id and grant id-token: write to move to Key Vault (.github#110, .github#275)."
  echo "source=repo-secret" >>"$GITHUB_OUTPUT"
  exit 0
fi

deprecated() {
  echo "::warning::The $1 input is deprecated and ignored: the value comes from App Configuration (.github#275). Stop passing it."
}
[ -z "$app_id" ] || deprecated app-id
[ -z "$key_vault_name" ] || deprecated key-vault-name
if [ "${HAS_PRIVATE_KEY:-}" = true ]; then
  echo "Key Vault over OIDC is used; ignoring the passed private key."
fi
[ -n "$client_id" ] || client_id="$DEFAULT_CLIENT_ID"
[ -n "$tenant_id" ] || tenant_id="$DEFAULT_TENANT_ID"
[[ "$client_id" =~ $uuid_re ]] || fail "azure-client-id must be a GUID or empty."
[[ "$tenant_id" =~ $uuid_re ]] || fail "azure-tenant-id must be a GUID or empty."

echo "Key source: Key Vault over GitHub OIDC."
{
  echo "source=oidc"
  echo "client_id=${client_id}"
  echo "tenant_id=${tenant_id}"
} >>"$GITHUB_OUTPUT"
