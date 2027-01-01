#!/usr/bin/env bash
# actions/app-config-read: only PUBLIC_, <NAME>_PUBLIC_ and GHA_ may be read
# (.github#167). First step, before the OIDC guard and the Azure sign-in.
set -euo pipefail
# BEGIN app-config-read-prefixes
allowed='^(([A-Z][A-Z0-9_]*_)?PUBLIC_|GHA_)$'
# app-config-list.sh reads every line (newlines become commas), so
# check every line too: read alone stops at the first newline.
IFS=',' read -r -a parts <<< "$(printf '%s' "${KEY_PREFIXES}" | tr '\n' ',')"
for raw in "${parts[@]}"; do
  p="${raw#"${raw%%[![:space:]]*}"}"
  p="${p%"${p##*[![:space:]]}"}"
  [ -z "${p}" ] && continue
  if [[ ! "${p}" =~ ${allowed} ]]; then
    # Escape it for the workflow command (%, CR, LF).
    p="${p//%/%25}"; p="${p//$'\r'/%0D}"; p="${p//$'\n'/%0A}"
    echo "::error::key_prefixes entry '${p}' is not allowed. Only PUBLIC_, <NAME>_PUBLIC_ and GHA_ may be read (.github#167)."
    exit 1
  fi
done
# A blank list passes here, as in .github#161; the read needs a prefix.
echo "OK key_prefixes"
# END app-config-read-prefixes
