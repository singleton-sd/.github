#!/usr/bin/env bash
# Tests for release-oidc-probe.sh with a stub curl (no network).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/release-oidc-probe.sh"
WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

FAKE_BIN="$WORKDIR/bin"
mkdir -p "$FAKE_BIN"
JWT="fake-github-oidc-jwt-value"
ACCESS="fake-entra-access-token-value"

# Stub curl: the OIDC request (URL with audience=) returns the fake JWT; the
# token exchange returns $FAKE_EXCHANGE_BODY and records the assertion it got.
cat >"$FAKE_BIN/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
url="${*: -1}"
case "$url" in
  *audience=api://AzureADTokenExchange)
    printf '{"value":"%s"}' "${FAKE_JWT:?}"
    ;;
  */oauth2/v2.0/token)
    for arg in "$@"; do
      case "$arg" in
        client_assertion=*) printf '%s' "${arg#client_assertion=}" >"${FAKE_ASSERTION_FILE:?}" ;;
      esac
    done
    printf '%s' "${FAKE_EXCHANGE_BODY:?}"
    ;;
  *)
    echo "unexpected curl url: $url" >&2
    exit 2
    ;;
esac
EOF
chmod +x "$FAKE_BIN/curl"

export PATH="$FAKE_BIN:$PATH"
export FAKE_JWT="$JWT"
export FAKE_ASSERTION_FILE="$WORKDIR/assertion"
export AZURE_RELEASE_CLIENT_ID="11111111-2222-3333-4444-555555555555"
export AZURE_TENANT_ID="66666666-7777-8888-9999-000000000000"
export ACTIONS_ID_TOKEN_REQUEST_URL="https://example.invalid/token?api-version=2.0"
export ACTIONS_ID_TOKEN_REQUEST_TOKEN="request-token"

OK_BODY="{\"access_token\":\"${ACCESS}\",\"token_type\":\"Bearer\"}"
NO_CRED_BODY='{"error":"invalid_client","error_description":"AADSTS700213: No matching federated identity record found for presented assertion subject.\r\nTrace ID: x","error_codes":[700213]}'
OTHER_BODY='{"error":"invalid_request","error_description":"AADSTS90002: Tenant not found.","error_codes":[90002]}'

OUT="$WORKDIR/out.txt"
run_probe() {
  local expect="$1" body="$2"
  set +e
  FAKE_EXCHANGE_BODY="$body" bash "$SCRIPT" "$expect" >"$OUT" 2>&1
  local got=$?
  set -e
  printf '%s' "$got"
}

assert_clean() {
  local label="$1"
  if grep -F -q -- "$ACCESS" "$OUT"; then
    echo "FAIL ${label}: access token printed"
    cat "$OUT"
    exit 1
  fi
  if grep -v '^::add-mask::' "$OUT" | grep -F -- "$JWT" >/dev/null; then
    echo "FAIL ${label}: OIDC token printed outside add-mask"
    cat "$OUT"
    exit 1
  fi
  grep -F -q -- "::add-mask::${JWT}" "$OUT" || {
    echo "FAIL ${label}: OIDC token not masked"
    cat "$OUT"
    exit 1
  }
}

check() {
  local label="$1" expect="$2" body="$3" want="$4" grep_for="$5"
  got="$(run_probe "$expect" "$body")"
  if [ "$want" = 0 ] && [ "$got" -ne 0 ]; then
    echo "FAIL ${label}: exit ${got}, want 0"
    cat "$OUT"
    exit 1
  fi
  if [ "$want" != 0 ] && [ "$got" -eq 0 ]; then
    echo "FAIL ${label}: exit 0, want non-zero"
    cat "$OUT"
    exit 1
  fi
  grep -F -q -- "$grep_for" "$OUT" || {
    echo "FAIL ${label}: output lacks '${grep_for}'"
    cat "$OUT"
    exit 1
  }
  assert_clean "$label"
  echo "OK ${label}"
}

check "accept + token" accept "$OK_BODY" 0 "accepted this job's OIDC subject"
[ "$(cat "$FAKE_ASSERTION_FILE")" = "$JWT" ] || { echo "FAIL: assertion not the OIDC token"; exit 1; }
check "accept + refused" accept "$NO_CRED_BODY" 1 "refused this job's OIDC subject"
check "reject + 700213" reject "$NO_CRED_BODY" 0 "AADSTS700213"
check "reject + token" reject "$OK_BODY" 1 "must be main-only"
check "reject + other error" reject "$OTHER_BODY" 1 "Expected AADSTS70021x"
check "reject + non-JSON" reject "<html>" 1 "non-JSON response"

# Bad inputs fail before any request.
set +e
AZURE_RELEASE_CLIENT_ID="not-a-guid" FAKE_EXCHANGE_BODY="$OK_BODY" bash "$SCRIPT" accept >"$OUT" 2>&1
got=$?
set -e
if ! { [ "$got" -ne 0 ] && grep -F -q "must be a GUID" "$OUT"; }; then echo "FAIL: bad client id accepted"; cat "$OUT"; exit 1; fi
set +e
ACTIONS_ID_TOKEN_REQUEST_URL="" FAKE_EXCHANGE_BODY="$OK_BODY" bash "$SCRIPT" accept >"$OUT" 2>&1
got=$?
set -e
if ! { [ "$got" -ne 0 ] && grep -F -q "id-token: write" "$OUT"; }; then echo "FAIL: missing id-token not reported"; cat "$OUT"; exit 1; fi
set +e
bash "$SCRIPT" maybe >"$OUT" 2>&1
got=$?
set -e
[ "$got" -ne 0 ] || { echo "FAIL: bad mode accepted"; exit 1; }
echo "OK bad inputs fail early"

echo "release-oidc-probe: all cases passed"
