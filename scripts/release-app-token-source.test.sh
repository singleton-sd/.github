#!/usr/bin/env bash
# Tests for release-app-token-source.sh.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/release-app-token-source.sh"
WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT
OUT="$WORKDIR/out.txt"
GH_OUT="$WORKDIR/github.output"

# run <want-exit 0|1> <want-source or -> <grep text> VAR=value...
run() {
  local want="$1" want_source="$2" text="$3"
  shift 3
  : >"$GH_OUT"
  set +e
  env -i PATH="$PATH" GITHUB_OUTPUT="$GH_OUT" "$@" bash "$SCRIPT" >"$OUT" 2>&1
  local got=$?
  set -e
  if { [ "$want" = 0 ] && [ "$got" -ne 0 ]; } || { [ "$want" != 0 ] && [ "$got" -eq 0 ]; }; then
    echo "FAIL [$*]: exit ${got}, want ${want}"
    cat "$OUT"
    exit 1
  fi
  if [ "$want_source" != - ]; then
    grep -F -x -q "source=${want_source}" "$GH_OUT" || {
      echo "FAIL [$*]: want source=${want_source}"
      cat "$GH_OUT"
      exit 1
    }
  elif [ -s "$GH_OUT" ]; then
    echo "FAIL [$*]: wrote an output on failure"
    exit 1
  fi
  grep -F -q -- "$text" "$OUT" || {
    echo "FAIL [$*]: output lacks '${text}'"
    cat "$OUT"
    exit 1
  }
}

# want_out <line> [label]: GITHUB_OUTPUT holds this exact line.
want_out() {
  grep -F -x -q -- "$1" "$GH_OUT" || {
    echo "FAIL: want '$1' in GITHUB_OUTPUT"
    cat "$GH_OUT"
    exit 1
  }
}
DEF_CLIENT=72b3e9de-7266-4b35-9ed9-06cbfb527f67
DEF_TENANT=9a0e57d7-e58e-4e8b-814d-037cd7d9015c
C=11111111-2222-3333-4444-555555555555
T=66666666-7777-8888-9999-000000000000

# .github#275: no input at all is the normal caller.
run 0 oidc "Key Vault over GitHub OIDC"
want_out "client_id=${DEF_CLIENT}"
want_out "tenant_id=${DEF_TENANT}"
echo "OK no inputs -> oidc with the built-in client and tenant IDs"
run 0 oidc "Key Vault over GitHub OIDC" AZURE_CLIENT_ID_IN="$C" AZURE_TENANT_ID_IN="$T"
want_out "client_id=${C}"
want_out "tenant_id=${T}"
echo "OK passed IDs win"
run 0 oidc "Key Vault over GitHub OIDC" AZURE_CLIENT_ID_IN="  " AZURE_TENANT_ID_IN="$T"
want_out "client_id=${DEF_CLIENT}"
want_out "tenant_id=${T}"
echo "OK an empty or blank ID input falls back to the constant"
run 0 oidc "ignoring the passed private key" HAS_PRIVATE_KEY=true
echo "OK a passed key without app-id (reusable workflows) -> oidc"
run 0 oidc "The app-id input is deprecated and ignored" APP_ID=1 AZURE_CLIENT_ID_IN="$C"
echo "OK app-id is ignored on the oidc path, with a warning naming it"
run 0 oidc "The key-vault-name input is deprecated and ignored" APP_ID=1 HAS_PRIVATE_KEY=true KEY_VAULT_NAME_IN=kv
echo "OK key-vault-name is ignored with a warning and selects oidc"
if grep -F -q -e "=1" -e "kv" "$OUT"; then
  echo "FAIL: a deprecated input's value was logged"
  cat "$OUT"
  exit 1
fi
echo "OK warnings name the input, never its value"
run 0 oidc "Key Vault over GitHub OIDC" AZURE_SUBSCRIPTION_ID_IN=s
echo "OK a passed subscription is ignored (.github#122)"

# The repo-secret path is unchanged for direct callers.
run 0 repo-secret "transition fallback" APP_ID=1 HAS_PRIVATE_KEY=true
echo "OK no Azure input + app-id + key -> repo-secret"
run 0 repo-secret "transition fallback" APP_ID=1 HAS_PRIVATE_KEY=true AZURE_CLIENT_ID_IN="  "
echo "OK whitespace-only Azure input counts as unset"
run 0 oidc "ignoring the passed private key" APP_ID=1 HAS_PRIVATE_KEY=true AZURE_CLIENT_ID_IN="$C"
echo "OK an Azure input wins over a passed key"

run 1 - "azure-client-id must be a GUID" AZURE_CLIENT_ID_IN=not-a-guid
echo "OK a bad client ID fails"
run 1 - "azure-tenant-id must be a GUID" "AZURE_TENANT_ID_IN=${T}
x"
echo "OK a bad tenant ID fails"

echo "release-app-token-source: all cases passed"
