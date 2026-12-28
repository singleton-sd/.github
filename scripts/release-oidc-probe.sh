#!/usr/bin/env bash
# Exchange this job's GitHub OIDC token for an Entra token on the release app
# (ssd-gha-release-oidc) and check the answer (.github#110).
#   release-oidc-probe.sh accept  -> exchange must succeed (main)
#   release-oidc-probe.sh reject  -> exchange must fail with AADSTS70021x
#                                    (no federated credential for this subject)
# Neither token is printed: the GitHub token is masked, and the Entra access
# token is discarded unread. Only error codes and descriptions are logged.
# Env: AZURE_RELEASE_CLIENT_ID, AZURE_TENANT_ID, ACTIONS_ID_TOKEN_REQUEST_URL,
# ACTIONS_ID_TOKEN_REQUEST_TOKEN. AZURE_LOGIN_HOST overrides the login host
# (tests only).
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

expect="${1:-}"
case "$expect" in
  accept | reject) ;;
  *) fail "usage: release-oidc-probe.sh accept|reject" ;;
esac

uuid_re='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
[[ "${AZURE_RELEASE_CLIENT_ID:-}" =~ $uuid_re ]] || fail "AZURE_RELEASE_CLIENT_ID must be a GUID (repo variable)."
[[ "${AZURE_TENANT_ID:-}" =~ $uuid_re ]] || fail "AZURE_TENANT_ID must be a GUID (repo variable)."
[ -n "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] || fail "ACTIONS_ID_TOKEN_REQUEST_URL is empty. Grant permissions: id-token: write."
[ -n "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ] || fail "ACTIONS_ID_TOKEN_REQUEST_TOKEN is empty."

login_host="${AZURE_LOGIN_HOST:-https://login.microsoftonline.com}"

id_json="$(curl -sSf --max-time 30 \
  -H "Authorization: bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}" \
  "${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=api://AzureADTokenExchange")" \
  || fail "Could not get a GitHub OIDC token."
jwt="$(printf '%s' "$id_json" | python3 -I -c 'import json,sys; sys.stdout.write(json.load(sys.stdin).get("value",""))')"
[ -n "$jwt" ] || fail "GitHub OIDC response had no token."
echo "::add-mask::${jwt}"

set +e
resp="$(curl -sS --max-time 30 \
  --data-urlencode "client_id=${AZURE_RELEASE_CLIENT_ID}" \
  --data-urlencode "grant_type=client_credentials" \
  --data-urlencode "scope=https://vault.azure.net/.default" \
  --data-urlencode "client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer" \
  --data-urlencode "client_assertion=${jwt}" \
  "${login_host}/${AZURE_TENANT_ID}/oauth2/v2.0/token")"
curl_status=$?
set -e
[ "$curl_status" -eq 0 ] || fail "Token exchange request failed (curl exit ${curl_status})."

# Prints "ok" when an access token came back, else "err <codes>\t<description>".
verdict="$(printf '%s' "$resp" | python3 -I -c '
import json, sys
try:
    body = json.load(sys.stdin)
except ValueError:
    print("bad\tnon-JSON response")
    sys.exit(0)
if body.get("access_token"):
    print("ok")
else:
    codes = " ".join(str(c) for c in body.get("error_codes", []))
    desc = (body.get("error_description") or "").splitlines()
    print("err " + codes + "\t" + (desc[0] if desc else ""))
')"

case "$verdict" in
  ok)
    if [ "$expect" = accept ]; then
      echo "OK the release app accepted this job's OIDC subject (${GITHUB_REF:-unknown ref})."
      exit 0
    fi
    fail "The release app accepted a non-main OIDC subject (${GITHUB_REF:-unknown ref}). Its federated credentials must be main-only."
    ;;
  err\ *)
    codes="${verdict#err }"
    codes="${codes%%$'\t'*}"
    desc="${verdict#*$'\t'}"
    echo "Entra answered error_codes=[${codes}]: ${desc}"
    if [ "$expect" = accept ]; then
      fail "The release app refused this job's OIDC subject (${GITHUB_REF:-unknown ref})."
    fi
    for code in $codes; do
      case "$code" in
        70021[0-9])
          echo "OK refused with AADSTS${code}: no federated credential for this subject."
          exit 0
          ;;
      esac
    done
    fail "Expected AADSTS70021x (no matching federated credential), got [${codes}]."
    ;;
  *)
    fail "Unexpected token exchange response: ${verdict#*$'\t'}"
    ;;
esac
