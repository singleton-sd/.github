#!/usr/bin/env bash
# actions/azure-oidc-login: key-vault-name and secrets come together or not
# at all. Reads KEY_VAULT_NAME and AZURE_OIDC_SECRETS; blanks count as empty.
set -euo pipefail
kv="${KEY_VAULT_NAME:-}"
secs="${AZURE_OIDC_SECRETS:-}"
kv="${kv#"${kv%%[![:space:]]*}"}"
secs="${secs#"${secs%%[![:space:]]*}"}"
if { [ -n "$kv" ] && [ -z "$secs" ]; } || { [ -z "$kv" ] && [ -n "$secs" ]; }; then
  echo "::error::key-vault-name and secrets must both be set or both be omitted."
  exit 1
fi
