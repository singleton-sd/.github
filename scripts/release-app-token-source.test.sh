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

ALL=(AZURE_CLIENT_ID_IN=c AZURE_TENANT_ID_IN=t KEY_VAULT_NAME_IN=kv)

run 0 oidc "Key Vault over GitHub OIDC" APP_ID=1 "${ALL[@]}"
echo "OK all Azure inputs -> oidc"
run 0 oidc "ignoring the passed private key" APP_ID=1 HAS_PRIVATE_KEY=true "${ALL[@]}"
echo "OK Azure inputs win over a passed key"
run 0 repo-secret "transition fallback" APP_ID=1 HAS_PRIVATE_KEY=true
echo "OK no Azure inputs + key -> repo-secret"
run 0 repo-secret "transition fallback" APP_ID=1 HAS_PRIVATE_KEY=true AZURE_CLIENT_ID_IN="  "
echo "OK whitespace-only Azure input counts as unset"
run 1 - "partly set (missing: key-vault-name)" APP_ID=1 HAS_PRIVATE_KEY=true \
  AZURE_CLIENT_ID_IN=c AZURE_TENANT_ID_IN=t
echo "OK partial Azure set fails, no fallback"
run 0 oidc "Key Vault over GitHub OIDC" APP_ID=1 "${ALL[@]}" AZURE_SUBSCRIPTION_ID_IN=s
echo "OK a passed subscription is ignored (.github#122)"
run 1 - "partly set (missing: azure-tenant-id key-vault-name)" APP_ID=1 HAS_PRIVATE_KEY=true \
  AZURE_CLIENT_ID_IN=c AZURE_SUBSCRIPTION_ID_IN=s
echo "OK subscription alone does not complete the set"
run 1 - "No key source" APP_ID=1 HAS_PRIVATE_KEY=false
echo "OK nothing set fails"
run 1 - "app-id is empty" HAS_PRIVATE_KEY=true "${ALL[@]}"
echo "OK empty app-id fails"

echo "release-app-token-source: all cases passed"
