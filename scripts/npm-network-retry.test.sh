#!/usr/bin/env bash
# Tests for scripts/npm-network-retry.sh with a fake npm, and that every
# shared workflow's npm ci goes through it (singleton-sd/engineering#449).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/npm-network-retry.sh"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

# Fake npm: line N of $T/plan is "<exit code> <npm error code>" for try N.
mkdir "$T/bin"
cat > "$T/bin/npm" <<'NPM'
#!/usr/bin/env bash
n=$(($(cat "$FAKE/count") + 1))
echo "$n" > "$FAKE/count"
printf '%s\n' "$*" >> "$FAKE/args"
echo "${npm_config_fetch_timeout:-unset} ${npm_config_fetch_retries:-unset}" > "$FAKE/limits"
read -r code err <<< "$(sed -n "${n}p" "$FAKE/plan")"
[ "$code" = 0 ] || printf 'npm error code %s\nnpm error network read %s\n' "$err" "$err" >&2
exit "$code"
NPM
chmod +x "$T/bin/npm"

# check <name> <expected exit code> <expected tries> <plan line>...
check() {
  local name="$1" want_code="$2" want_tries="$3" code=0
  shift 3
  printf '%s\n' "$@" > "$T/plan"
  echo 0 > "$T/count"
  : > "$T/args"
  FAKE="$T" PATH="$T/bin:$PATH" NPM_RETRY_DELAYS="0 0" \
    bash "$SCRIPT" npm ci --ignore-scripts --prefix "a b" > "$T/out" 2>&1 || code=$?
  [ "$code" = "$want_code" ] || { cat "$T/out"; fail "$name: exit $code, expected $want_code"; }
  [ "$(cat "$T/count")" = "$want_tries" ] || fail "$name: $(cat "$T/count") tries, expected $want_tries"
  [ "$(sort -u "$T/args")" = "ci --ignore-scripts --prefix a b" ] || fail "$name: arguments changed"
}

check "first try passes" 0 1 "0"
check "one timeout, then passes" 0 2 "146 ETIMEDOUT" "0"
check "two resets, then passes" 0 3 "1 ECONNRESET" "1 ECONNRESET" "0"
# npm's own timeout codes, for a registry that stalls without closing, and
# answers that mean "try later": 408, 429 and 5xx, Cloudflare's 52x included.
for err in EIDLETIMEOUT ECONNECTIONTIMEOUT ERESPONSETIMEOUT ETRANSFERTIMEOUT FETCH_ERROR E408 E429 E503 E522; do
  check "$err, then passes" 0 2 "1 $err" "0"
done
check "timeouts on every try" 146 3 "146 ETIMEDOUT" "146 ETIMEDOUT" "146 ETIMEDOUT"
check "integrity error is not retried" 1 1 "1 EINTEGRITY" "0"
check "lockfile mismatch is not retried" 1 1 "1 EUSAGE" "0"
check "missing package is not retried" 1 1 "1 E404" "0"
check "integrity error after a timeout stops" 1 2 "146 ETIMEDOUT" "1 EINTEGRITY" "0"

[ "$(cat "$T/limits")" = "30000 1" ] || fail "npm limits: $(cat "$T/limits"), expected 30000 1"
npm_config_fetch_timeout=1234 npm_config_fetch_retries=0 check "limits set by the caller are kept" 0 1 "0"
[ "$(cat "$T/limits")" = "1234 0" ] || fail "the caller's npm limits were replaced"

code=0
bash "$SCRIPT" echo hi > /dev/null 2>&1 || code=$?
[ "$code" = 2 ] || fail "a command other than npm is refused"

# self-test.yml runs on GitHub-hosted runners and tests this repository only.
direct="$(grep -nE '(^|[[:space:]])npm ci([[:space:]]|$)' "$ROOT"/.github/workflows/*.yml \
  | grep -vE '/self-test\.yml:|:[[:space:]]*#|npm-network-retry\.sh"? npm ci' || true)"
[ -z "$direct" ] || fail "npm ci without npm-network-retry.sh: $direct"

echo "npm-network-retry tests passed"
