#!/usr/bin/env bash
# actions/app-config-read: drop this action's Azure session after the read
# (.github#208, #220). Never with login: false; that session is the caller's.
set -euo pipefail
# BEGIN azure-logout
: "${AZURE_CONFIG_DIR:?must be the folder of this session}"
# The folder (token caches included) always goes, also when the
# logout fails.
trap 'rm -rf "${AZURE_CONFIG_DIR}"' EXIT
if command -v az >/dev/null 2>&1; then
  az logout >/dev/null 2>&1 || true
  az account clear >/dev/null 2>&1 || true
  if az account show >/dev/null 2>&1; then
    echo "::error::The Azure CLI is still signed in after az logout; refusing to run caller steps with it."
    exit 1
  fi
fi
echo "OK Azure CLI signed out"
# END azure-logout
