#!/usr/bin/env bash
# Runs an npm command and tries again when it fails on a network error
# (singleton-sd/engineering#449). Any other failure, such as a lockfile or
# integrity error, fails at once with npm's own exit code.
#
# Usage: npm-network-retry.sh npm ci --ignore-scripts ...
# NPM_RETRY_DELAYS: seconds to wait before each new try (default "5 15", so
# three tries in all).
# NPM_RETRY_TRY_LIMIT: seconds before a hanging try is stopped (default 80).
# The last try has no limit, so a very slow network can still finish.
set -euo pipefail

if [ "${1:-}" != npm ]; then
  echo "::error::npm-network-retry: usage: npm-network-retry.sh npm <args>"
  exit 2
fi

# npm's defaults (5 minutes of silence, 2 retries per request) outlast the
# 5-minute commitlint job. With these, one download that never answers costs
# 70 s per try, so three tries fit. In a full registry outage the job limit
# may end the run first. The timeout counts silence only, so a slow download
# still finishes.
export npm_config_fetch_timeout="${npm_config_fetch_timeout:-30000}"
export npm_config_fetch_retries="${npm_config_fetch_retries:-1}"

read -r -a delays <<< "${NPM_RETRY_DELAYS-5 15}"
tries=$((${#delays[@]} + 1))
limit="${NPM_RETRY_TRY_LIMIT:-80}"
log="$(mktemp)"
trap 'rm -f "$log"' EXIT

project=.
args=("$@")
for ((i = 0; i < $#; i++)); do
  if [ "${args[i]}" = --prefix ]; then project="${args[i + 1]:-.}"; fi
done

for ((try = 1; try <= tries; try++)); do
  code=0
  # npm does not time out a connection that hangs in the TLS handshake.
  if [ "$try" -lt "$tries" ]; then
    timeout -k 5 "$limit" "$@" 2>&1 | tee "$log" || code="${PIPESTATUS[0]}"
  else
    "$@" 2>&1 | tee "$log" || code="${PIPESTATUS[0]}"
  fi
  if [ "$code" -eq 0 ]; then
    missing="$(node "$(dirname "$0")/npm-optional-missing.mjs" "$project")"
    if [ -z "$missing" ]; then
      exit 0
    fi
    # The paths come from the caller's package-lock.json: encode % and CR
    # for the workflow command, and join lines with ", " (.github#365).
    shown="${missing//'%'/%25}"; shown="${shown//$'\r'/%0D}"; shown="${shown//$'\n'/, }"
    echo "::warning::npm skipped optional packages it could not download: ${shown}"
  elif [ "$try" -lt "$tries" ] && { [ "$code" -eq 124 ] || [ "$code" -eq 137 ]; }; then
    echo "::warning::npm did not finish in ${limit}s"
  elif ! grep -qE '^npm (error|ERR!) code (ETIMEDOUT|ESOCKETTIMEDOUT|ERR_SOCKET_TIMEOUT|EIDLETIMEOUT|ECONNECTIONTIMEOUT|ERESPONSETIMEOUT|ETRANSFERTIMEOUT|FETCH_ERROR|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|E408|E429|E5[0-9][0-9])$' "$log"; then
    exit "$code"
  fi
  if [ "$try" -lt "$tries" ]; then
    delay="${delays[try - 1]}"
    echo "::warning::npm network error (try ${try} of ${tries}); trying again in ${delay}s"
    sleep "$delay"
  fi
done
# As npm does: a missing optional package alone is not a failure.
if [ "$code" -ne 0 ]; then
  echo "::error::npm still fails on a network error after ${tries} tries"
fi
exit "$code"
