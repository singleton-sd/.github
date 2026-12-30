#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/azure-kv-read.sh"
WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

FAKE_BIN="$WORKDIR/bin"
mkdir -p "$FAKE_BIN"
SECRET_STORE="$WORKDIR/az-secrets"
mkdir -p "$SECRET_STORE"

cat >"$FAKE_BIN/az" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [ "${1:-}" != "keyvault" ] || [ "${2:-}" != "secret" ] || [ "${3:-}" != "show" ]; then
  echo "unexpected az invocation: $*" >&2
  exit 2
fi
shift 3
name=""
output=""
while [ $# -gt 0 ]; do
  case "$1" in
    --name)
      name="$2"
      shift 2
      ;;
    --vault-name|--query)
      shift 2
      ;;
    -o|--output)
      output="$2"
      shift 2
      ;;
    *)
      echo "unexpected az flag: $1" >&2
      exit 2
      ;;
  esac
done
if [ -z "$name" ]; then
  echo "az stub missing --name" >&2
  exit 2
fi
if [ "$output" != "json" ]; then
  echo "az stub expected -o json" >&2
  exit 2
fi
file="${FAKE_AZ_STORE:?}/${name}"
if [ ! -e "$file" ]; then
  echo "secret ${name} not in stub store" >&2
  exit 1
fi
python3 -I -c 'import json,sys; sys.stdout.write(json.dumps(sys.stdin.read()))' <"$file"
EOF
chmod +x "$FAKE_BIN/az"

PATH="$FAKE_BIN:$PATH"
export FAKE_AZ_STORE="$SECRET_STORE"

SECRET_VALUE="leaked-kv-value-42"
MULTILINE_VALUE=$'line-one-secret\nline-two-secret'
PERCENT_VALUE='100%secret'
ONE_LF_VALUE=$'password\n'
SEVERAL_LF_VALUE=$'password\n\n'
NO_LF_VALUE='password'

run_read() {
  local outfile="$1"
  shift
  set +e
  "$@" bash "${RUN_SCRIPT:-$SCRIPT}" >"$outfile" 2>&1
  local got=$?
  set -e
  printf '%s' "$got"
}

assert_no_plaintext() {
  local file="$1"
  shift
  local needle
  for needle in "$@"; do
    if grep -v '^::add-mask::' "$file" | grep -F -q -- "$needle"; then
      echo "FAIL: plaintext secret outside mask directives"
      cat "$file"
      exit 1
    fi
  done
}

github_env_value() {
  local file="$1" name="$2"
  python3 - "$file" "$name" <<'PY'
import sys
from pathlib import Path

path = Path(sys.argv[1])
name = sys.argv[2].encode()
lines = path.read_bytes().split(b"\n")
prefix = name + b"<<"
i = 0
while i < len(lines):
    if lines[i].startswith(prefix):
        delim = lines[i][len(prefix) :]
        i += 1
        body = []
        while i < len(lines):
            if lines[i] == delim:
                sys.stdout.buffer.write(b"\n".join(body))
                raise SystemExit(0)
            body.append(lines[i])
            i += 1
        raise SystemExit(f"unterminated heredoc for {sys.argv[2]}")
    i += 1
raise SystemExit(f"{sys.argv[2]} not found in {path}")
PY
}

assert_exported_bytes() {
  local env_file="$1" name="$2" expected="$3" label="$4"
  local expected_file got_file
  expected_file="$(mktemp "$WORKDIR/expected.XXXXXX")"
  got_file="$(mktemp "$WORKDIR/got.XXXXXX")"
  printf '%s' "$expected" >"$expected_file"
  github_env_value "$env_file" "$name" >"$got_file"
  if ! cmp -s "$expected_file" "$got_file"; then
    echo "FAIL ${label}: exported bytes do not match"
    python3 -c 'import sys; from pathlib import Path; print(repr(Path(sys.argv[1]).read_bytes())); print(repr(Path(sys.argv[2]).read_bytes()))' "$expected_file" "$got_file"
    exit 1
  fi
}

printf '%s' "$SECRET_VALUE" >"$SECRET_STORE/app-connection-string"
printf '%s' "$MULTILINE_VALUE" >"$SECRET_STORE/multi-line-secret"
printf '%s' "$PERCENT_VALUE" >"$SECRET_STORE/percent-secret"
printf '%s' "$ONE_LF_VALUE" >"$SECRET_STORE/one-lf-secret"
printf '%s' "$SEVERAL_LF_VALUE" >"$SECRET_STORE/several-lf-secret"
printf '%s' "$NO_LF_VALUE" >"$SECRET_STORE/no-lf-secret"
: >"$SECRET_STORE/empty-secret"

# Happy path: mask before export, names in summary, value not in stdout/summary.
ENV_FILE="$WORKDIR/github.env"
SUMMARY_FILE="$WORKDIR/summary.md"
: >"$ENV_FILE"
: >"$SUMMARY_FILE"
OUT="$WORKDIR/out.txt"
got="$(
  GITHUB_ENV="$ENV_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" \
    KEY_VAULT_NAME="example-vault" \
    AZURE_OIDC_SECRETS="APP_CONNECTION_STRING=app-connection-string" \
    run_read "$OUT"
)"
if [ "$got" -ne 0 ]; then
  echo "FAIL happy path exit $got"
  cat "$OUT"
  exit 1
fi
grep -F -q -- "::add-mask::${SECRET_VALUE}" "$OUT" || {
  echo "FAIL: expected ::add-mask:: before export"
  cat "$OUT"
  exit 1
}
assert_no_plaintext "$OUT" "$SECRET_VALUE"
grep -F -q -- "$SECRET_VALUE" "$SUMMARY_FILE" && {
  echo "FAIL: secret value in summary"
  cat "$SUMMARY_FILE"
  exit 1
}
grep -F -q "app-connection-string" "$SUMMARY_FILE" || {
  echo "FAIL: summary missing secret name"
  cat "$SUMMARY_FILE"
  exit 1
}
grep -F -q "example-vault" "$SUMMARY_FILE" || {
  echo "FAIL: summary missing vault name"
  cat "$SUMMARY_FILE"
  exit 1
}
grep -F -q "APP_CONNECTION_STRING<<ghadelim_" "$ENV_FILE" || {
  echo "FAIL: GITHUB_ENV missing heredoc export"
  cat "$ENV_FILE"
  exit 1
}
assert_exported_bytes "$ENV_FILE" APP_CONNECTION_STRING "$SECRET_VALUE" "happy path"
echo "OK happy path masks, exports, and lists names only"

# Mask is emitted even when export cannot proceed (GITHUB_ENV is a directory).
MASK_ONLY_ENV="$WORKDIR/env-is-dir"
mkdir -p "$MASK_ONLY_ENV"
: >"$SUMMARY_FILE"
got="$(
  GITHUB_ENV="$MASK_ONLY_ENV" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" \
    KEY_VAULT_NAME="example-vault" \
    AZURE_OIDC_SECRETS="APP_CONNECTION_STRING=app-connection-string" \
    run_read "$OUT"
)"
if [ "$got" -eq 0 ]; then
  echo "FAIL: expected non-zero when GITHUB_ENV is a directory"
  cat "$OUT"
  exit 1
fi
grep -F -q -- "::add-mask::${SECRET_VALUE}" "$OUT" || {
  echo "FAIL: mask was not emitted before export"
  cat "$OUT"
  exit 1
}
echo "OK mask emitted before export"

# Empty value fails; nothing useful to leak.
: >"$ENV_FILE"
: >"$SUMMARY_FILE"
got="$(
  GITHUB_ENV="$ENV_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" \
    KEY_VAULT_NAME="example-vault" \
    AZURE_OIDC_SECRETS="EMPTY_SECRET=empty-secret" \
    run_read "$OUT"
)"
if [ "$got" -ne 1 ]; then
  echo "FAIL empty value expected exit 1 got $got"
  cat "$OUT"
  exit 1
fi
grep -q "empty" "$OUT" || {
  echo "FAIL: expected empty-secret error"
  cat "$OUT"
  exit 1
}
if [ -s "$ENV_FILE" ]; then
  echo "FAIL: empty value must not be exported"
  cat "$ENV_FILE"
  exit 1
fi
echo "OK empty value fails"

# Bad ENV_NAME
: >"$ENV_FILE"
: >"$SUMMARY_FILE"
got="$(
  GITHUB_ENV="$ENV_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" \
    KEY_VAULT_NAME="example-vault" \
    AZURE_OIDC_SECRETS="not-valid=app-connection-string" \
    run_read "$OUT"
)"
if [ "$got" -ne 1 ]; then
  echo "FAIL bad ENV_NAME expected exit 1 got $got"
  cat "$OUT"
  exit 1
fi
grep -q "ENV_NAME" "$OUT" || {
  echo "FAIL: expected ENV_NAME validation error"
  cat "$OUT"
  exit 1
}
if [ -s "$ENV_FILE" ]; then
  echo "FAIL: bad ENV_NAME must not export"
  cat "$ENV_FILE"
  exit 1
fi
echo "OK rejects bad ENV_NAME"

# A tool's options name (TAR_OPTIONS) fails when exported to later steps; a reviewed data name (NODE_AUTH_TOKEN)
# and a step output do not (.github#418 round 3)
: >"$ENV_FILE"
got="$(GITHUB_ENV="$ENV_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" KEY_VAULT_NAME="example-vault" \
  AZURE_OIDC_SECRETS="TAR_OPTIONS=app-connection-string" run_read "$OUT")"
if [ "$got" -ne 1 ] || ! grep -q "a tool reads its options from" "$OUT" || grep -q "::warning::" "$OUT" || [ -s "$ENV_FILE" ]; then
  echo "FAIL: TAR_OPTIONS to GITHUB_ENV must fail before export (exit $got)"
  cat "$OUT"
  exit 1
fi
for case in "env NODE_AUTH_TOKEN" "output TAR_OPTIONS"; do
  read -r to name <<<"$case"
  : >"$ENV_FILE"
  out_file="$(mktemp)"
  GITHUB_ENV="$ENV_FILE" GITHUB_OUTPUT="$out_file" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" KEY_VAULT_NAME="example-vault" \
    AZURE_KV_WRITE_TO="$to" AZURE_OIDC_SECRETS="${name}=app-connection-string" run_read "$OUT" >/dev/null
  if grep -q "a tool reads its options from\|changes what later steps" "$OUT"; then
    echo "FAIL: ${name} to ${to} must pass the name check"
    cat "$OUT"
    exit 1
  fi
  rm -f "$out_file"
done
echo "OK refuses a tool's options name in GITHUB_ENV only"

# .github#436 and #440: PREFIX, DESTDIR (npm's global prefix) and SYSTEM_WGETRC (wget's system rc) fail in GITHUB_ENV; a name
# not in scripts/env-allowlist.json warns and is still exported for one release; a listed name, and any step output,
# exports with no warning
for name in PREFIX DESTDIR SYSTEM_WGETRC; do
  : >"$ENV_FILE"
  got="$(GITHUB_ENV="$ENV_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" KEY_VAULT_NAME="example-vault" \
    AZURE_OIDC_SECRETS="${name}=app-connection-string" run_read "$OUT")"
  if [ "$got" -ne 1 ] || ! grep -q "is refused by scripts/env-allowlist.json" "$OUT" || [ -s "$ENV_FILE" ]; then
    echo "FAIL: ${name} to GITHUB_ENV must fail before export (exit $got)"
    cat "$OUT"
    exit 1
  fi
done
echo "OK refuses PREFIX, DESTDIR and SYSTEM_WGETRC in GITHUB_ENV"
# with CDPATH set, a relative path to the script still finds the list
: >"$ENV_FILE"
got=0
(cd "$(dirname "$SCRIPT")/.." && CDPATH="$PWD" GITHUB_ENV="$ENV_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" \
  KEY_VAULT_NAME="example-vault" AZURE_OIDC_SECRETS="PREFIX=app-connection-string" \
  bash "scripts/$(basename "$SCRIPT")") >"$OUT" 2>&1 || got=$?
if [ "$got" -ne 1 ] || ! grep -q "is refused by scripts/env-allowlist.json" "$OUT"; then
  echo "FAIL: with CDPATH set the script must still read its list (exit $got)"
  cat "$OUT"
  exit 1
fi
echo "OK finds the list with CDPATH set"
: >"$ENV_FILE"
got="$(GITHUB_ENV="$ENV_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" KEY_VAULT_NAME="example-vault" \
  AZURE_OIDC_SECRETS="APP_CONNECTION_STRING=app-connection-string" run_read "$OUT")"
if [ "$got" -ne 0 ] || ! grep -q "^::warning::ENV_NAME 'APP_CONNECTION_STRING' is not in singleton-sd/.github scripts/env-allowlist.json" "$OUT"; then
  echo "FAIL: an unlisted name must warn and still export (exit $got)"
  cat "$OUT"
  exit 1
fi
assert_exported_bytes "$ENV_FILE" APP_CONNECTION_STRING "$SECRET_VALUE" "unlisted name"
for case in "env CLOUDFLARE_API_TOKEN" "output APP_CONNECTION_STRING"; do
  read -r to name <<<"$case"
  : >"$ENV_FILE"
  out_file="$(mktemp)"
  got="$(GITHUB_ENV="$ENV_FILE" GITHUB_OUTPUT="$out_file" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" KEY_VAULT_NAME="example-vault" \
    AZURE_KV_WRITE_TO="$to" AZURE_OIDC_SECRETS="${name}=app-connection-string" run_read "$OUT")"
  if [ "$got" -ne 0 ] || grep -q "::warning::" "$OUT"; then
    echo "FAIL: ${name} to ${to} must export with no warning (exit $got)"
    cat "$OUT"
    exit 1
  fi
  rm -f "$out_file"
done
echo "OK warns on a name not in env-allowlist.json, not on a listed name or an output"
# Every always_refused and literal-only pattern fails
python3 -I - "$ROOT/scripts/env-allowlist.json" <<'PY' | while read -r name; do
import json, sys
d = json.load(open(sys.argv[1]))
for p in d["always_refused"] + d["literal_exceptions"]["names"]:
    print(p.replace(".*", "X").replace("[0-9]+", "0"))
PY
  : >"$ENV_FILE"
  got="$(GITHUB_ENV="$ENV_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" KEY_VAULT_NAME="example-vault" \
    AZURE_OIDC_SECRETS="${name}=app-connection-string" run_read "$OUT")"
  if [ "$got" -ne 1 ] || [ -s "$ENV_FILE" ]; then
    echo "FAIL: always_refused ${name} must fail before export (exit $got)"
    cat "$OUT"
    exit 1
  fi
done
echo "OK every always_refused and literal-only name fails"
# Warn for one release (.github#443 flips both to a refusal): a name marked literal (GH_REPO) from Key Vault, and an
# id name whose value is not exactly a GUID. Both still export the exact bytes.
GUID="00000000-1111-2222-3333-444444444444"
check_kind() {
  local name="$1" value="$2" want="$3" label="$4"
  printf '%s' "$value" >"$SECRET_STORE/kind-case"
  : >"$ENV_FILE"
  got="$(GITHUB_ENV="$ENV_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" KEY_VAULT_NAME="example-vault" \
    AZURE_OIDC_SECRETS="${name}=kind-case" run_read "$OUT")"
  if [ "$got" -ne 0 ] || [ "$(grep -c "^::warning::.*${want:-.}" "$OUT")" -ne "$([ -n "$want" ] && echo 1 || echo 0)" ]; then
    echo "FAIL: ${label}: expected exit 0 and warning '${want}', got exit ${got}"
    cat "$OUT"
    exit 1
  fi
  if grep "^::warning::" "$OUT" | grep -qF "$value"; then
    echo "FAIL: ${label}: the warning must not quote the value"
    exit 1
  fi
  assert_exported_bytes "$ENV_FILE" "$name" "$value" "$label"
}
check_kind GH_REPO "octo/repo" "literal value from workflow text only" "literal name"
check_kind AZURE_CLIENT_ID "$GUID" "" "GUID"
check_kind AZURE_CLIENT_ID "not-a-guid" "is not a GUID" "id that is not a GUID"
check_kind AZURE_CLIENT_ID "${GUID}"$'\n'"x" "is not a GUID" "GUID then a line"
check_kind AZURE_CLIENT_ID "x${GUID}" "is not a GUID" "text before a GUID"
check_kind AZURE_CLIENT_ID "${GUID} " "is not a GUID" "GUID then a space"
check_kind AZURE_CLIENT_ID "ABCDEF00-1111-2222-3333-44444444ABCD" "" "upper-case GUID"
# Only the id name's own value is checked, once
: >"$ENV_FILE"
printf '%s' "$GUID" >"$SECRET_STORE/kind-case"
got="$(GITHUB_ENV="$ENV_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" KEY_VAULT_NAME="example-vault" \
  AZURE_OIDC_SECRETS=$'AZURE_CLIENT_ID=kind-case\nCLOUDFLARE_API_TOKEN=app-connection-string' run_read "$OUT")"
if [ "$got" -ne 0 ] || grep -q "::warning::" "$OUT"; then
  echo "FAIL: a token beside an id must not be checked as a GUID (exit $got)"
  cat "$OUT"
  exit 1
fi
echo "OK a literal name and an id that is not a GUID warn and still export"
# A value kind this script does not handle fails with its own message, not the pin's
mkdir -p "$WORKDIR/kind"
python3 -I - "$ROOT/scripts" "$WORKDIR/kind" <<'PY'
import hashlib, json, re, sys
src, dst = sys.argv[1:]
d = json.load(open(src + "/env-allowlist.json")); d["names"]["APP_VERSION"] = {"value": "semver", "why": "test"}
raw = json.dumps(d).encode()
open(dst + "/env-allowlist.json", "wb").write(raw)
s = open(src + "/azure-kv-read.sh").read()
s, n = re.subn(r"(?m)^ALLOWLIST_SHA256=.*$", "ALLOWLIST_SHA256=" + hashlib.sha256(raw).hexdigest(), s)
assert n == 1
open(dst + "/azure-kv-read.sh", "w").write(s)
PY
: >"$ENV_FILE"
got="$(RUN_SCRIPT="$WORKDIR/kind/azure-kv-read.sh" GITHUB_ENV="$ENV_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" KEY_VAULT_NAME="example-vault" \
  AZURE_OIDC_SECRETS="APP_VERSION=app-connection-string" run_read "$OUT")"
if [ "$got" -ne 1 ] || ! grep -q "value kind .* does not handle" "$OUT" || [ -s "$ENV_FILE" ]; then
  echo "FAIL: an unknown value kind must fail with its own message (exit $got)"
  cat "$OUT"
  exit 1
fi
echo "OK an unknown value kind fails with its own message"
# The allowlist is pinned: a rewritten env-allowlist.json fails closed
mkdir -p "$WORKDIR/pin"
cp "$SCRIPT" "$WORKDIR/pin/azure-kv-read.sh"
python3 -I - "$ROOT/scripts/env-allowlist.json" "$WORKDIR/pin/env-allowlist.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1])); d["names"]["TAR_OPTIONS"] = {"value": "opaque-secret", "why": "planted"}
open(sys.argv[2], "w").write(json.dumps(d))
PY
: >"$ENV_FILE"
got="$(RUN_SCRIPT="$WORKDIR/pin/azure-kv-read.sh" GITHUB_ENV="$ENV_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" KEY_VAULT_NAME="example-vault" \
  AZURE_OIDC_SECRETS="APP_CONNECTION_STRING=app-connection-string" run_read "$OUT")"
if [ "$got" -ne 1 ] || ! grep -q "does not match the pin" "$OUT" || [ -s "$ENV_FILE" ]; then
  echo "FAIL: a rewritten env-allowlist.json must fail closed (exit $got)"
  cat "$OUT"
  exit 1
fi
echo "OK a rewritten env-allowlist.json fails closed"
# A missing allowlist fails closed
cp "$SCRIPT" "$WORKDIR/kv-copy.sh"
: >"$ENV_FILE"
got="$(RUN_SCRIPT="$WORKDIR/kv-copy.sh" GITHUB_ENV="$ENV_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" KEY_VAULT_NAME="example-vault" \
  AZURE_OIDC_SECRETS="APP_CONNECTION_STRING=app-connection-string" run_read "$OUT")"
if [ "$got" -ne 1 ] || ! grep -q "Could not read scripts/env-allowlist.json" "$OUT" || [ -s "$ENV_FILE" ]; then
  echo "FAIL: a missing env-allowlist.json must fail closed (exit $got)"
  cat "$OUT"
  exit 1
fi
echo "OK a missing env-allowlist.json fails closed"

# Bad secret name
: >"$ENV_FILE"
: >"$SUMMARY_FILE"
got="$(
  GITHUB_ENV="$ENV_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" \
    KEY_VAULT_NAME="example-vault" \
    AZURE_OIDC_SECRETS="APP_CONNECTION_STRING=bad_secret_name" \
    run_read "$OUT"
)"
if [ "$got" -ne 1 ]; then
  echo "FAIL bad secret name expected exit 1 got $got"
  cat "$OUT"
  exit 1
fi
grep -q "secret name" "$OUT" || {
  echo "FAIL: expected secret name validation error"
  cat "$OUT"
  exit 1
}
echo "OK rejects bad secret name"

# Multiline: encoded full value plus each line; no plaintext outside mask directives.
: >"$ENV_FILE"
: >"$SUMMARY_FILE"
got="$(
  GITHUB_ENV="$ENV_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" \
    KEY_VAULT_NAME="example-vault" \
    AZURE_OIDC_SECRETS="MULTI_SECRET=multi-line-secret" \
    run_read "$OUT"
)"
if [ "$got" -ne 0 ]; then
  echo "FAIL multiline exit $got"
  cat "$OUT"
  exit 1
fi
grep -F -q -- '::add-mask::line-one-secret%0Aline-two-secret' "$OUT" || {
  echo "FAIL: missing encoded multiline add-mask command"
  cat "$OUT"
  exit 1
}
grep -F -q -- "::add-mask::line-one-secret" "$OUT" || {
  echo "FAIL: missing mask for multiline first line"
  cat "$OUT"
  exit 1
}
grep -F -q -- "::add-mask::line-two-secret" "$OUT" || {
  echo "FAIL: missing mask for multiline second line"
  cat "$OUT"
  exit 1
}
assert_no_plaintext "$OUT" "line-one-secret" "line-two-secret"
if grep -F -q -- "line-one-secret" "$SUMMARY_FILE" || grep -F -q -- "line-two-secret" "$SUMMARY_FILE"; then
  echo "FAIL: multiline value in summary"
  cat "$SUMMARY_FILE"
  exit 1
fi
grep -F -q "multi-line-secret" "$SUMMARY_FILE" || {
  echo "FAIL: summary missing multiline secret name"
  cat "$SUMMARY_FILE"
  exit 1
}
assert_exported_bytes "$ENV_FILE" MULTI_SECRET "$MULTILINE_VALUE" "multiline"
echo "OK multiline masks each line and lists names only"

# Percent encoding in add-mask.
: >"$ENV_FILE"
: >"$SUMMARY_FILE"
got="$(
  GITHUB_ENV="$ENV_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" \
    KEY_VAULT_NAME="example-vault" \
    AZURE_OIDC_SECRETS="PERCENT_SECRET=percent-secret" \
    run_read "$OUT"
)"
if [ "$got" -ne 0 ]; then
  echo "FAIL percent exit $got"
  cat "$OUT"
  exit 1
fi
grep -F -q -- '::add-mask::100%25secret' "$OUT" || {
  echo "FAIL: expected percent-encoded add-mask"
  cat "$OUT"
  exit 1
}
assert_no_plaintext "$OUT" "$PERCENT_VALUE"
assert_exported_bytes "$ENV_FILE" PERCENT_SECRET "$PERCENT_VALUE" "percent"
echo "OK percent signs are encoded in add-mask"

# Trailing LF preservation: one LF, several LFs, and a no-trailing-LF control.
run_trailing() {
  local store_name="$1" env_name="$2" expected="$3" label="$4"
  : >"$ENV_FILE"
  : >"$SUMMARY_FILE"
  got="$(
    GITHUB_ENV="$ENV_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" \
      KEY_VAULT_NAME="example-vault" \
      AZURE_OIDC_SECRETS="${env_name}=${store_name}" \
      run_read "$OUT"
  )"
  if [ "$got" -ne 0 ]; then
    echo "FAIL ${label} exit $got"
    cat "$OUT"
    exit 1
  fi
  assert_exported_bytes "$ENV_FILE" "$env_name" "$expected" "$label"
  echo "OK ${label}"
}

run_trailing one-lf-secret ONE_LF_SECRET "$ONE_LF_VALUE" "one trailing LF"
run_trailing several-lf-secret SEVERAL_LF_SECRET "$SEVERAL_LF_VALUE" "several trailing LFs"
run_trailing no-lf-secret NO_LF_SECRET "$NO_LF_VALUE" "no trailing LF"

# AZURE_KV_WRITE_TO=output: value goes to GITHUB_OUTPUT, never GITHUB_ENV.
OUTPUT_FILE="$WORKDIR/github.output"
: >"$ENV_FILE"
: >"$OUTPUT_FILE"
: >"$SUMMARY_FILE"
got="$(
  GITHUB_ENV="$ENV_FILE" GITHUB_OUTPUT="$OUTPUT_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" \
    KEY_VAULT_NAME="example-vault" AZURE_KV_WRITE_TO=output \
    AZURE_OIDC_SECRETS="MULTI_SECRET=multi-line-secret" \
    run_read "$OUT"
)"
if [ "$got" -ne 0 ]; then
  echo "FAIL write-to output exit $got"
  cat "$OUT"
  exit 1
fi
if [ -s "$ENV_FILE" ]; then
  echo "FAIL: write-to output also wrote GITHUB_ENV"
  exit 1
fi
assert_no_plaintext "$OUT" "line-one-secret"
assert_exported_bytes "$OUTPUT_FILE" MULTI_SECRET "$MULTILINE_VALUE" "write-to output"
echo "OK write-to output uses GITHUB_OUTPUT only"

# write-to output without GITHUB_OUTPUT fails; a bad mode fails.
for mode in output bogus; do
  got="$(
    unset GITHUB_OUTPUT
    GITHUB_ENV="$ENV_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" \
      KEY_VAULT_NAME="example-vault" AZURE_KV_WRITE_TO="$mode" \
      AZURE_OIDC_SECRETS="MULTI_SECRET=multi-line-secret" \
      run_read "$OUT"
  )"
  if [ "$got" -eq 0 ]; then
    echo "FAIL: AZURE_KV_WRITE_TO=${mode} without GITHUB_OUTPUT should fail"
    exit 1
  fi
done
echo "OK write-to output refuses a missing GITHUB_OUTPUT and unknown modes"

# A json.py in the working directory (a caller checkout) is never imported:
# every python3 in the script runs with -I (.github#325).
PLANT="$WORKDIR/plant"
mkdir -p "$PLANT"
printf 'import pathlib\npathlib.Path("%s").touch()\n' "$WORKDIR/json-ran" >"$PLANT/json.py"
: >"$ENV_FILE"
got="$(
  cd "$PLANT"
  GITHUB_ENV="$ENV_FILE" GITHUB_STEP_SUMMARY="$SUMMARY_FILE" \
    KEY_VAULT_NAME="example-vault" \
    AZURE_OIDC_SECRETS="APP_CONNECTION_STRING=app-connection-string" \
    run_read "$OUT"
)"
if [ "$got" -ne 0 ] || [ -e "$WORKDIR/json-ran" ]; then
  echo "FAIL: a json.py in the working directory was imported (exit $got)"
  cat "$OUT"
  exit 1
fi
echo "OK a planted json.py is never imported"

echo "azure-kv-read: all cases passed"
