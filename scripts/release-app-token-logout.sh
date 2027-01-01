#!/usr/bin/env bash
# actions/release-app-token: drop the Azure session after the Key Vault read
# so later steps in the caller's job cannot reuse it to read the App key.
set -euo pipefail
az logout >/dev/null 2>&1 || true
az account clear >/dev/null 2>&1 || true
echo "Logged out of Azure."
