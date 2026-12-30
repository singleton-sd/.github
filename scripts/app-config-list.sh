#!/usr/bin/env bash
# One az appconfig kv list per prefix. --endpoint + --auth-mode login only.
# Never a store-name ARM lookup, never resolve Key Vault, never credential list.
#
# Two modes (.github#82, ADR-031 Amendment 1, dual-mode):
# - label read (default, APP_CONFIG_APP_PREFIX empty): one list per key
#   prefix, labels \0, pipeline, then APP_CONFIG_LABEL. Unchanged.
# - app prefix read (APP_CONFIG_APP_PREFIX set to "<product>" or
#   "<product>,<repo-or-service>"): one list of unlabeled "<prefix>:*" keys
#   per app prefix, or, with APP_CONFIG_SNAPSHOT, one list of that snapshot
#   (az refuses key and label filters on a snapshot; app-config-apply.mjs
#   keeps only the app prefixes' unlabeled keys).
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

if [ -z "${APP_CONFIG_ENDPOINT:-}" ]; then
  fail "APP_CONFIG_ENDPOINT is required."
fi
app_prefix_raw="${APP_CONFIG_APP_PREFIX:-}"
snapshot="${APP_CONFIG_SNAPSHOT:-}"
if [ -n "${snapshot}" ] && [ -z "${app_prefix_raw//[[:space:],]/}" ]; then
  fail "APP_CONFIG_SNAPSHOT needs APP_CONFIG_APP_PREFIX: a snapshot is read with app prefixes only."
fi
if [ -z "${app_prefix_raw//[[:space:],]/}" ] && [ -z "${APP_CONFIG_LABEL:-}" ]; then
  fail "APP_CONFIG_LABEL is required."
fi
if [ -z "${APP_CONFIG_KEY_PREFIXES:-}" ]; then
  fail "APP_CONFIG_KEY_PREFIXES is required."
fi

case "${APP_CONFIG_ENDPOINT}" in
  https://*) ;;
  *)
    fail "APP_CONFIG_ENDPOINT must be an https data-plane URL (--endpoint), not a store name."
    ;;
esac

# This run's az calls only: never install an extension at run time. Not az config set,
# which with login: false would change the caller's own ~/.azure for later steps.
export AZURE_EXTENSION_USE_DYNAMIC_INSTALL=no

# A private folder, removed on exit: the app prefix and snapshot reads
# list keys that are not public (internal settings, Key Vault reference
# URIs), and nothing may leave them on the runner's disk (.github#82).
workdir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/appconfig.XXXXXX")"
trap 'rm -rf "${workdir}"' EXIT
files=()
i=0

# Collapse newlines so a YAML folded/literal key_prefixes value still
# splits on commas. `read` otherwise stops at the first newline.
normalized="$(printf '%s' "${APP_CONFIG_KEY_PREFIXES}" | tr '\n' ',')"
IFS=',' read -r -a prefixes <<< "${normalized}"

if [ -n "${app_prefix_raw//[[:space:],]/}" ]; then
  # App prefix read. key_prefixes are still checked here, as in the label
  # read; app-config-apply.mjs applies them to the stripped names.
  for raw in "${prefixes[@]}"; do
    prefix="${raw#"${raw%%[![:space:]]*}"}"
    prefix="${prefix%"${prefix##*[![:space:]]}"}"
    if [ -n "$prefix" ] && [[ ! "$prefix" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
      fail "Invalid key prefix '${prefix}'."
    fi
  done
  IFS=',' read -r -a app_parts <<< "$(printf '%s' "${app_prefix_raw}" | tr '\n' ',')"
  app_prefixes=()
  for raw in "${app_parts[@]}"; do
    p="${raw#"${raw%%[![:space:]]*}"}"
    p="${p%"${p##*[![:space:]]}"}"
    [ -z "$p" ] && continue
    # ADR-031 §3: lowercase prefix, the colon is added here.
    if [[ ! "$p" =~ ^[a-z][a-z0-9-]*$ ]]; then
      fail "Invalid app prefix '${p}': lowercase letters, digits and '-', starting with a letter, without the ':'."
    fi
    for seen in "${app_prefixes[@]}"; do
      [ "$seen" = "$p" ] && fail "App prefix '${p}' is listed twice."
    done
    app_prefixes+=("$p")
  done
  if [ "${#app_prefixes[@]}" -gt 2 ]; then
    fail "APP_CONFIG_APP_PREFIX takes at most two prefixes: <product>,<repo-or-service>."
  fi
  if [ -n "${snapshot}" ]; then
    if [[ ! "${snapshot}" =~ ^[A-Za-z0-9._-]{1,256}$ ]]; then
      fail "Invalid snapshot name: letters, digits, '.', '_' and '-' only."
    fi
    f="${workdir}/appconfig-snapshot.json"
    az appconfig kv list \
      --endpoint "${APP_CONFIG_ENDPOINT}" \
      --auth-mode login \
      --snapshot "${snapshot}" \
      --resolve-keyvault false \
      --all \
      --output json \
      >"$f"
    files+=("$f")
  else
    for p in "${app_prefixes[@]}"; do
      i=$((i + 1))
      f="${workdir}/appconfig-${i}.json"
      # Unlabeled only: labels are variants (ADR-031 §4), not read yet.
      az appconfig kv list \
        --endpoint "${APP_CONFIG_ENDPOINT}" \
        --auth-mode login \
        --key "${p}:*" \
        --label "\0" \
        --resolve-keyvault false \
        --all \
        --output json \
        >"$f"
      files+=("$f")
    done
  fi
  prefixes=()
fi

for raw in "${prefixes[@]}"; do
  prefix="${raw#"${raw%%[![:space:]]*}"}"
  prefix="${prefix%"${prefix##*[![:space:]]}"}"
  if [ -z "$prefix" ]; then
    continue
  fi
  if [[ ! "$prefix" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
    fail "Invalid key prefix '${prefix}'."
  fi
  i=$((i + 1))
  f="${workdir}/appconfig-${i}.json"
  # Labels: unlabeled (\0), reserved pipeline (ADR-021), then repo label.
  az appconfig kv list \
    --endpoint "${APP_CONFIG_ENDPOINT}" \
    --auth-mode login \
    --key "${prefix}*" \
    --label "\0,pipeline,${APP_CONFIG_LABEL}" \
    --resolve-keyvault false \
    --all \
    --output json \
    >"$f"
  files+=("$f")
done

if [ "${#files[@]}" -eq 0 ]; then
  fail "APP_CONFIG_KEY_PREFIXES is empty."
fi

python3 -I - "${files[@]}" <<'PY'
import json
import sys

items = []
for path in sys.argv[1:]:
    with open(path, encoding="utf-8") as handle:
        chunk = json.load(handle)
    if not isinstance(chunk, list):
        raise SystemExit(f"az appconfig kv list must return a JSON array: {path}")
    items.extend(chunk)
json.dump(items, sys.stdout)
PY
