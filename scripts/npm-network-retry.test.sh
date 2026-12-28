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
# "0 partial" leaves the optional package out, and "hang" never finishes.
mkdir "$T/bin"
cat > "$T/bin/npm" <<'NPM'
#!/usr/bin/env bash
n=$(($(cat "$FAKE/count") + 1))
echo "$n" > "$FAKE/count"
printf '%s\n' "$*" >> "$FAKE/args"
echo "${npm_config_fetch_timeout:-unset} ${npm_config_fetch_retries:-unset}" > "$FAKE/limits"
read -r code err <<< "$(sed -n "${n}p" "$FAKE/plan")"
[ "$code" != hang ] || exec sleep 60
rm -rf "a b/node_modules"
if [ "$code" = 0 ] && [ "$err" != partial ]; then
  mkdir -p "a b/node_modules/native"
  echo '{}' > "a b/node_modules/native/package.json"
fi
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
  (cd "$T" && FAKE="$T" PATH="$T/bin:$PATH" NPM_RETRY_DELAYS="0 0" NPM_RETRY_TRY_LIMIT=1 \
    bash "$SCRIPT" npm ci --ignore-scripts --prefix "a b") > "$T/out" 2>&1 || code=$?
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

check "a hanging try is stopped" 0 2 "hang" "0"
check "integrity error after a hanging try stops" 1 2 "hang" "1 EINTEGRITY" "0"

# Only the package for this platform counts as missing.
mkdir -p "$T/a b"
node -e '
  const { platform: os, arch: cpu } = process;
  const packages = {
    "": {},
    "node_modules/native": { optional: true, os: [os], cpu: [cpu] },
    "node_modules/other-os": { optional: true, os: ["aix"] },
    "node_modules/not-here": { optional: true, os: ["!" + os] },
    "node_modules/no-platform": { optional: true },
  };
  require("fs").writeFileSync(process.argv[1], JSON.stringify({ packages }));
' "$T/a b/package-lock.json"
check "optional package installed" 0 1 "0"
check "optional package missing, then installed" 0 2 "0 partial" "0"
check "optional package always missing passes as npm does" 0 3 "0 partial" "0 partial" "0 partial"
grep -q 'could not download: node_modules/native$' "$T/out" || fail "the missing optional package is not named"

# .github#365: the paths come from the caller's lock file, so % and CR are
# encoded in the warning and cannot end it or start another command.
cp "$T/a b/package-lock.json" "$T/lock.json"
node -e '
  const { platform: os, arch: cpu } = process;
  const packages = {
    "": {},
    "node_modules/x\r::stop-commands::tok": { optional: true, os: [os], cpu: [cpu] },
    "node_modules/p%0A##[notice]y": { optional: true, os: [os], cpu: [cpu] },
  };
  require("fs").writeFileSync(process.argv[1], JSON.stringify({ packages }));
' "$T/a b/package-lock.json"
check "optional package names carrying commands" 0 3 "0 partial" "0 partial" "0 partial"
! LC_ALL=C grep -q $'\r' "$T/out" || fail "a raw CR from a lock-file path reached the log"
grep -qF 'could not download: node_modules/x%0D::stop-commands::tok, node_modules/p%250A##[notice]y' "$T/out" ||
  fail "lock-file paths are not encoded in the warning: $(cat -A "$T/out")"
cp "$T/lock.json" "$T/a b/package-lock.json"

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
