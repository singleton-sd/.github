#!/usr/bin/env bash
# shellcheck disable=SC2016 # expected summaries hold literal backticks
# .github#82: the opt-in app prefix read and snapshot read of
# actions/app-config-read (BEGIN/END app-config-read-mode), through
# app-config-list.sh | app-config-apply.mjs with the offline az stub.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FIX="$ROOT/tests/fixtures/app-config"
ACTION="$ROOT/actions/app-config-read/action.yml"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }
mkdir -p "$T/bin"
cp "$FIX/az-stub.sh" "$T/bin/az"
chmod +x "$T/bin/az"

python3 -I - "$ACTION" "$T/mode.sh" <<'PY' || fail "could not read the app-config-read-mode block"
import re, sys, textwrap
found = re.findall(r"# BEGIN app-config-read-mode\n(.*?)\n *# END app-config-read-mode", open(sys.argv[1]).read(), re.S)
if len(found) != 1:
    sys.exit(f"expected one app-config-read-mode block, found {len(found)}")
open(sys.argv[2], "w").write("set -euo pipefail\n" + textwrap.dedent(found[0]) + "\necho LABEL_READ\n")
PY

# run <fixture> <app_prefix> [snapshot] [label]
run() {
  : >"$T/env"; : >"$T/output"; : >"$T/summary"; : >"$T/az.log"
  mkdir -p "$T/tmp"
  PATH="$T/bin:$PATH" RUNNER_TEMP="$T/tmp" REPO_ROOT="$ROOT" \
    APP_CONFIG_ENDPOINT="${APP_CONFIG_ENDPOINT_OVERRIDE:-https://ssd-global-appcs-build-prod-ae.azconfig.io}" \
    APP_CONFIG_STORE="ssd-global-appcs-build-prod-ae" \
    APP_CONFIG_KEY_PREFIXES="PUBLIC_,NEXT_PUBLIC_,GHA_" \
    APP_CONFIG_FIXTURE="$FIX/$1" APP_CONFIG_AZ_LOG="$T/az.log" \
    APP_CONFIG_APP_PREFIX_INPUT="$2" APP_CONFIG_SNAPSHOT_INPUT="${3-}" APP_CONFIG_LABEL_INPUT="${4-}" \
    GITHUB_ENV="$T/env" GITHUB_OUTPUT="$T/output" GITHUB_STEP_SUMMARY="$T/summary" \
    bash "$T/mode.sh" >"$T/out" 2>&1
}
all_text() { cat "$T/out" "$T/env" "$T/output" "$T/summary"; }
no_leak() {
  if all_text | grep -E 'should-not-appear|POSTGRES_HOST|SMTP_PASSWORD'; then fail "$1: a skipped key leaked"; fi
}

# Live keys: one unlabeled list per app prefix, product first.
run app-prefix.json "leasemate,leasemate-marketing" || fail "app prefix read failed: $(cat "$T/out")"
grep -q LABEL_READ "$T/out" && fail "the app prefix read fell through to the label read"
[ "$(wc -l <"$T/az.log")" -eq 2 ] || fail "expected 2 az calls: $(cat "$T/az.log")"
grep -qF 'key=leasemate:* label=\0 resolve=false' <<<"$(sed -n 1p "$T/az.log")" || fail "first call: $(cat "$T/az.log")"
grep -qF 'key=leasemate-marketing:* label=\0 resolve=false' <<<"$(sed -n 2p "$T/az.log")" || fail "second call: $(cat "$T/az.log")"
python3 -I - "$T/output" <<'PY' || fail "applied output"
import json, re, sys
text = open(sys.argv[1]).read()
m = re.search(r"applied<<(\S+)\n(.*)\n\1\n", text, re.S)
applied = json.loads(m.group(2))
want = {
    "PUBLIC_SITE_NAME": "LeaseMate Marketing",
    "PUBLIC_LEAD_INTAKE_ENABLED": "false",
    "GHA_PAGES_BASE_URL": "https://leasemate.example.test",
    "NEXT_PUBLIC_APP_URL": "https://app.leasemate.example.test",
}
if applied != want:
    sys.exit(f"applied {applied} != {want}")
if "count=4\n" not in text:
    sys.exit("count must be 4")
PY
grep -qx 'PUBLIC_SITE_NAME<<APPCONFIG_[0-9a-f]*' "$T/env" || fail "GITHUB_ENV must carry the stripped name"
grep -q 'leasemate:' "$T/env" && fail "GITHUB_ENV must not carry a prefix"
grep -qF '`leasemate-marketing:PUBLIC_SITE_NAME`' "$T/summary" || fail "the summary names the full key"
grep -qF 'live keys' "$T/summary" || fail "the summary names the source"
grep -qF 'Store: `ssd-global-appcs-build-prod-ae`, live keys' "$T/summary" || fail "the summary names the store"
no_leak "live read"

# The summary names the store of the endpoint actually read.
APP_CONFIG_ENDPOINT_OVERRIDE="https://ssd-global-appcs-runtime-prod-ae.azconfig.io/" run app-prefix.json "leasemate" "leasemate-20261223-abc1234" || fail "runtime endpoint: $(cat "$T/out")"
grep -qF 'Store: `ssd-global-appcs-runtime-prod-ae`, snapshot `leasemate-20261223-abc1234`' "$T/summary" || fail "the summary must name the runtime store: $(cat "$T/summary")"
grep -qF 'endpoint=https://ssd-global-appcs-runtime-prod-ae.azconfig.io/ snapshot=' "$T/az.log" || fail "runtime endpoint not used"

# One prefix only.
run app-prefix.json "leasemate" || fail "one prefix failed: $(cat "$T/out")"
grep -q '"PUBLIC_SITE_NAME":"LeaseMate"' "$T/output" || fail "one prefix: product value expected"
grep -q GHA_PAGES_BASE_URL "$T/output" && fail "one prefix: the app key must not be read"
[ "$(wc -l <"$T/az.log")" -eq 1 ] || fail "one prefix: one az call"
no_leak "one prefix"

# Snapshot: one call, no key or label filter; other prefixes and labels skipped.
run app-prefix.json "leasemate,leasemate-marketing" "leasemate-marketing-20261223-abc1234" || fail "snapshot read failed: $(cat "$T/out")"
[ "$(cat "$T/az.log")" = "endpoint=https://ssd-global-appcs-build-prod-ae.azconfig.io snapshot=leasemate-marketing-20261223-abc1234 resolve=false" ] \
  || fail "snapshot call: $(cat "$T/az.log")"
grep -q '"PUBLIC_SITE_NAME":"LeaseMate Marketing"' "$T/output" || fail "snapshot: the app value wins"
grep -q 'count=4' "$T/output" || fail "snapshot: count must be 4"
grep -qF 'snapshot `leasemate-marketing-20261223-abc1234`' "$T/summary" || fail "snapshot: the summary names it"
no_leak "snapshot read"

# The wrong snapshot (no key under the app prefixes) fails.
if run unlabeled.json "leasemate" "inkads-20261223-abc1234"; then fail "a snapshot without the app's keys must fail"; fi
grep -q 'No unlabeled key under leasemate: in snapshot' "$T/out" || fail "no wrong-snapshot error: $(cat "$T/out")"
# No key under any app prefix fails; one empty prefix only warns.
if run app-prefix.json "leasemat,leasemate-marketin"; then fail "app prefixes with no key must fail"; fi
grep -q 'No unlabeled key under leasemat: or leasemate-marketin: in the store' "$T/out" || fail "no typo error: $(cat "$T/out")"
run app-prefix.json "leasemate,leasemate-web" || fail "an empty repo prefix must pass: $(cat "$T/out")"
grep -q '::warning::No unlabeled key under leasemate-web:' "$T/out" || fail "no warning for an empty repo prefix"
# The listed keys (internal ones included) do not stay on disk.
[ -z "$(find "$T/tmp" -mindepth 1 -print -quit)" ] || fail "app-config-list.sh left files in RUNNER_TEMP: $(find "$T/tmp")"

# A Key Vault reference in a public key still fails, without its value.
if run app-prefix-keyvault-ref.json "leasemate,leasemate-marketing"; then fail "a public Key Vault reference must fail"; fi
grep -q 'Refusing Key Vault reference for leasemate-marketing:PUBLIC_SECRET_THING' "$T/out" || fail "no reference error: $(cat "$T/out")"
[ ! -s "$T/env" ] || fail "nothing may reach GITHUB_ENV after a reference"
no_leak "reference"
if run app-prefix-keyvault-ref.json "leasemate,leasemate-marketing" "snap"; then fail "a public Key Vault reference in a snapshot must fail"; fi
grep -q 'Refusing Key Vault reference' "$T/out" || fail "no reference error in the snapshot read"

# Refused inputs, before any az call.
expect_fail() {
  local want="$1"; shift
  if run "$@"; then fail "should fail: $*"; fi
  grep -qF -- "$want" "$T/out" || fail "expected '${want}' for $*: $(cat "$T/out")"
  [ ! -s "$T/az.log" ] || fail "az ran for refused input $*"
}
expect_fail "label and app_prefix cannot be used together" app-prefix.json "leasemate" "" "leasemate-marketing"
expect_fail "snapshot needs app_prefix" app-prefix.json "" "snap"
expect_fail "Invalid app prefix 'LeaseMate'" app-prefix.json "LeaseMate"
expect_fail "Invalid app prefix 'leasemate:'" app-prefix.json "leasemate:"
expect_fail "Invalid app prefix 'lease*'" app-prefix.json "lease*"
expect_fail "Invalid app prefix 'a b'" app-prefix.json "a b"
expect_fail "at most two prefixes" app-prefix.json "a,b,c"
expect_fail "listed twice" app-prefix.json "a,a"
expect_fail "Invalid snapshot name" app-prefix.json "leasemate" "bad name"
expect_fail "Invalid snapshot name" app-prefix.json "leasemate" "--key=x"
expect_fail "Invalid snapshot name" app-prefix.json "leasemate" "$(printf 'a\nb')"

# No app_prefix: the label read runs (and is covered by app-config-golden.test.sh).
run happy-path.json "" "" "" || fail "label read: $(cat "$T/out")"
grep -q LABEL_READ "$T/out" || fail "no app_prefix must fall through to the label read"
[ ! -s "$T/az.log" ] || fail "the mode block itself must not call az in label mode"

echo "OK app-config app prefix and snapshot read"
