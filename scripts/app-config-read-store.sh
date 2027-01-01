#!/usr/bin/env bash
# actions/app-config-read: only the build and prod stores, and the prod store
# only with app_prefix, before the Azure sign-in (.github#186, #202).
set -euo pipefail
# BEGIN app-config-read-store
case "${STORE_ENDPOINT}" in
  # A trailing slash worked before this check, so it stays valid here.
  # The prod store must be exact: the check after the read compares it.
  https://ssd-global-appcs-build-prod-ae.azconfig.io | https://ssd-global-appcs-build-prod-ae.azconfig.io/) ;;
  https://ssd-global-appcs-runtime-prod-ae.azconfig.io)
    if [ -z "${APP_PREFIX//[[:space:],]/}" ]; then
      echo "::error::The endpoint is the prod store, so app_prefix is required: that store has no build keys by label (.github#186)."
      exit 1
    fi
    ;;
  *)
    echo "::error::The App Configuration endpoint must be exactly one of https://ssd-global-appcs-build-prod-ae.azconfig.io and https://ssd-global-appcs-runtime-prod-ae.azconfig.io (.github#186)."
    exit 1
    ;;
esac
echo "OK endpoint"
# END app-config-read-store
