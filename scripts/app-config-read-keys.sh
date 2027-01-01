#!/usr/bin/env bash
# actions/app-config-read: list keys and apply them. Values only in env:
# (.github#440 step 3). With login: false the caller's own session is used.
set -euo pipefail
if [ -n "${SESSION_DIR}" ]; then
  export AZURE_CONFIG_DIR="${SESSION_DIR}"
fi
REPO_ROOT="$(cd "${GITHUB_ACTION_PATH}/../.." && pwd)"
export APP_CONFIG_STORE="ssd-global-appcs-build-prod-ae"
# BEGIN app-config-read-mode
# .github#82: app_prefix opts in to the ADR-031 app prefix read.
# Without it the label read below runs exactly as before.
unset APP_CONFIG_APP_PREFIX APP_CONFIG_SNAPSHOT
if [ -n "${APP_CONFIG_APP_PREFIX_INPUT//[[:space:],]/}" ]; then
  if [ -n "${APP_CONFIG_LABEL_INPUT:-}" ]; then
    echo "::error::label and app_prefix cannot be used together: the app prefix read takes unlabeled keys only."
    exit 1
  fi
  export APP_CONFIG_APP_PREFIX="${APP_CONFIG_APP_PREFIX_INPUT}"
  export APP_CONFIG_SNAPSHOT="${APP_CONFIG_SNAPSHOT_INPUT:-}"
  # The audit names the store actually read: the endpoint's host label.
  store_host="${APP_CONFIG_ENDPOINT#https://}"
  store_host="${store_host%%/*}"
  export APP_CONFIG_STORE="${store_host%%.*}"
  bash "${REPO_ROOT}/scripts/app-config-list.sh" \
    | node "${REPO_ROOT}/scripts/app-config-apply.mjs"
  exit 0
fi
if [ -n "${APP_CONFIG_SNAPSHOT_INPUT:-}" ]; then
  echo "::error::snapshot needs app_prefix: a snapshot is read with app prefixes only."
  exit 1
fi
# END app-config-read-mode
label="${APP_CONFIG_LABEL_INPUT:-}"
if [ -z "$label" ]; then
  label="${APP_CONFIG_REPO_NAME:-}"
fi
if [ -z "$label" ]; then
  echo "::error::label is empty and github.event.repository.name is unavailable."
  exit 1
fi
export APP_CONFIG_LABEL="$label"
bash "${REPO_ROOT}/scripts/app-config-list.sh" \
  | node "${REPO_ROOT}/scripts/app-config-apply.mjs"
