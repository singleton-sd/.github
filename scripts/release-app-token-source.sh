#!/usr/bin/env bash
# Pick where actions/release-app-token gets the singleton-release App key
# (.github#110):
#   oidc        all three Azure inputs set (client, tenant, vault; no
#               subscription, .github#122): read it from Key Vault over GitHub
#               OIDC (main-only federated credential). A passed private key is
#               ignored.
#   repo-secret no Azure input set and a private key passed: use that key
#               (transition fallback until callers grant id-token: write).
# Anything else fails: a partial Azure set is a misconfiguration, not a
# reason to fall back. Writes source=<oidc|repo-secret> to GITHUB_OUTPUT.
# Logs which path it took, never a value.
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

[ -n "${GITHUB_OUTPUT:-}" ] || fail "GITHUB_OUTPUT is not set."
[ -n "$(trim "${APP_ID:-}")" ] || fail "app-id is empty. Set vars.RELEASE_APP_ID for the singleton-release GitHub App."

set_names=()
unset_names=()
for pair in \
  "azure-client-id=${AZURE_CLIENT_ID_IN:-}" \
  "azure-tenant-id=${AZURE_TENANT_ID_IN:-}" \
  "key-vault-name=${KEY_VAULT_NAME_IN:-}"; do
  name="${pair%%=*}"
  value="$(trim "${pair#*=}")"
  if [ -n "$value" ]; then
    set_names+=("$name")
  else
    unset_names+=("$name")
  fi
done

if [ "${#set_names[@]}" -eq 3 ]; then
  if [ -n "${HAS_PRIVATE_KEY:-}" ] && [ "${HAS_PRIVATE_KEY}" = true ]; then
    echo "Azure OIDC inputs are set; ignoring the passed private key."
  fi
  echo "Key source: Key Vault over GitHub OIDC."
  echo "source=oidc" >>"$GITHUB_OUTPUT"
  exit 0
fi

if [ "${#set_names[@]}" -gt 0 ]; then
  fail "Azure OIDC inputs are partly set (missing: ${unset_names[*]}). Set all of AZURE_RELEASE_CLIENT_ID, AZURE_TENANT_ID and AZURE_RELEASE_KEY_VAULT_NAME, or none."
fi

if [ "${HAS_PRIVATE_KEY:-}" = true ]; then
  echo "::warning::Key source: the RELEASE_APP_PRIVATE_KEY repo secret (transition fallback). Set the AZURE_RELEASE_* variables and grant id-token: write to move to Key Vault (.github#110)."
  echo "source=repo-secret" >>"$GITHUB_OUTPUT"
  exit 0
fi

fail "No key source: set the AZURE_RELEASE_* variables and grant id-token: write (Key Vault over OIDC), or pass private-key."
