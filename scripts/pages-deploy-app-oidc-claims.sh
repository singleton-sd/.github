#!/usr/bin/env bash
# Print this deploy job's GitHub OIDC claims for the Azure audience, before
# azure-oidc-login and on dry runs too (.github#531). Never print, store or
# pass on the token or the request token.
# Env: ACTIONS_ID_TOKEN_REQUEST_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN.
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

[ -n "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] || fail "ACTIONS_ID_TOKEN_REQUEST_URL is empty. Grant permissions: id-token: write."
[ -n "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ] || fail "ACTIONS_ID_TOKEN_REQUEST_TOKEN is empty."

id_json="$(curl -sSf --max-time 30 \
  -H "Authorization: bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}" \
  "${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=api://AzureADTokenExchange")" \
  || fail "Could not get a GitHub OIDC token."
jwt="$(printf '%s' "$id_json" | python3 -I -c 'import json,sys; sys.stdout.write(json.load(sys.stdin).get("value") or "")')"
[ -n "$jwt" ] || fail "GitHub OIDC response had no token."

# Decode the payload only. The JWT stays in this variable and is never printed.
claims="$(printf '%s' "$jwt" | python3 -I -c '
import base64, json, sys
raw = sys.stdin.read().strip()
parts = raw.split(".")
if len(parts) != 3 or not parts[1]:
    print("bad jwt: expected three segments", file=sys.stderr)
    sys.exit(1)
pad = "=" * ((4 - len(parts[1]) % 4) % 4)
try:
    payload = json.loads(base64.urlsafe_b64decode(parts[1] + pad))
except Exception:
    print("bad jwt: payload is not JSON", file=sys.stderr)
    sys.exit(1)
if not isinstance(payload, dict):
    print("bad jwt: payload is not an object", file=sys.stderr)
    sys.exit(1)
keys = ("sub", "repository_id", "ref", "event_name", "job_workflow_ref")
missing = [k for k in keys if k not in payload]
if missing:
    print("OIDC token is missing claim " + missing[0], file=sys.stderr)
    sys.exit(1)
for k in keys:
    v = payload[k]
    if isinstance(v, int) and not isinstance(v, bool):
        v = str(v)
    if not isinstance(v, str) or v == "":
        print("OIDC claim " + k + " is not a non-empty string", file=sys.stderr)
        sys.exit(1)
    v = v.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
    print(k + "=" + v)
')" || fail "Could not read the GitHub OIDC claims."

printf '%s\n' "$claims"
unset jwt id_json
