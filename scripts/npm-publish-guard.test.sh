#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/npm-publish-guard.sh"
WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

run_guard() {
  local outfile="$1"
  shift
  set +e
  env -u GITHUB_OUTPUT -u NODE_AUTH_TOKEN -u NPM_TOKEN \
    -u ACTIONS_ID_TOKEN_REQUEST_URL \
    "$@" bash "$SCRIPT" >"$outfile" 2>&1
  local got=$?
  set -e
  printf '%s' "$got"
}

assert_exit() {
  local want="$1" label="$2"
  shift 2
  local out got
  out="$(mktemp)"
  got="$(run_guard "$out" "$@")"
  if [ "$got" -ne "$want" ]; then
    echo "FAIL ${label}: expected exit ${want} got ${got}"
    cat "$out"
    rm -f "$out"
    exit 1
  fi
  echo "$out"
}

assert_no_leak() {
  local file="$1" needle="$2" label="$3"
  if grep -F -q -- "$needle" "$file"; then
    echo "FAIL ${label}: leaked value in guard output"
    cat "$file"
    exit 1
  fi
}

write_pkg() {
  local dir="$1"
  shift
  mkdir -p "$dir"
  printf '%s\n' "$@" >"$dir/package.json"
}

LEAK="should-not-appear-guard-value"

out="$(assert_exit 1 "missing id-token" WORKING_DIRECTORY="$WORKDIR")"
grep -q "id-token" "$out" || {
  echo "FAIL: expected id-token hint when ACTIONS_ID_TOKEN_REQUEST_URL is empty"
  cat "$out"
  exit 1
}
rm -f "$out"
echo "OK rejects missing ACTIONS_ID_TOKEN_REQUEST_URL"

out="$(assert_exit 1 "NODE_AUTH_TOKEN set" NODE_AUTH_TOKEN="$LEAK" ACTIONS_ID_TOKEN_REQUEST_URL="https://example.test/idtoken")"
assert_no_leak "$out" "$LEAK" "NODE_AUTH_TOKEN"
grep -q "NODE_AUTH_TOKEN" "$out" || {
  echo "FAIL: expected NODE_AUTH_TOKEN in error message"
  cat "$out"
  exit 1
}
rm -f "$out"
echo "OK rejects NODE_AUTH_TOKEN"

out="$(assert_exit 1 "NPM_TOKEN set" NPM_TOKEN="$LEAK" ACTIONS_ID_TOKEN_REQUEST_URL="https://example.test/idtoken")"
assert_no_leak "$out" "$LEAK" "NPM_TOKEN"
grep -q "NPM_TOKEN" "$out" || {
  echo "FAIL: expected NPM_TOKEN in error message"
  cat "$out"
  exit 1
}
rm -f "$out"
echo "OK rejects NPM_TOKEN"

private="$WORKDIR/private"
write_pkg "$private" '{ "name": "@singleton-sd-selftest/private", "version": "1.0.0", "private": true }'
out="$(assert_exit 1 "private package" WORKING_DIRECTORY="$private" ACTIONS_ID_TOKEN_REQUEST_URL="https://example.test/idtoken")"
grep -q "private: true" "$out" || {
  echo "FAIL: expected private: true in error message"
  cat "$out"
  exit 1
}
rm -f "$out"
echo "OK rejects private: true"

for key in tag dist deprecated; do
  field="$WORKDIR/field-$key"
  write_pkg "$field" "{ \"name\": \"@singleton-sd-selftest/field\", \"version\": \"1.0.0\", \"$key\": \"latest\" }"
  out="$(assert_exit 1 "top-level $key" WORKING_DIRECTORY="$field" ACTIONS_ID_TOKEN_REQUEST_URL="https://example.test/idtoken")"
  grep -q "has a top-level \"$key\"" "$out" || {
    echo "FAIL: expected the top-level $key error"
    cat "$out"
    exit 1
  }
done
echo "OK rejects a top-level tag, dist or deprecated (.github#464)"

missing_name="$WORKDIR/missing-name"
write_pkg "$missing_name" '{ "version": "1.0.0" }'
out="$(assert_exit 1 "missing name" WORKING_DIRECTORY="$missing_name" ACTIONS_ID_TOKEN_REQUEST_URL="https://example.test/idtoken")"
grep -q "name" "$out" || {
  echo "FAIL: expected name in error message"
  cat "$out"
  exit 1
}
rm -f "$out"
echo "OK rejects missing name"

missing_version="$WORKDIR/missing-version"
write_pkg "$missing_version" '{ "name": "@singleton-sd-selftest/no-version" }'
out="$(assert_exit 1 "missing version" WORKING_DIRECTORY="$missing_version" ACTIONS_ID_TOKEN_REQUEST_URL="https://example.test/idtoken")"
grep -q "version" "$out" || {
  echo "FAIL: expected version in error message"
  cat "$out"
  exit 1
}
rm -f "$out"
echo "OK rejects missing version"

# .github#91: a name or version that could break the one-line outputs, or
# is not a valid npm name or semver version, is refused before any output.
reject_meta() { # label grep-text name-json version-json
  local dir="$WORKDIR/bad-$RANDOM$RANDOM" outf="$WORKDIR/gh-output-$RANDOM"
  write_pkg "$dir" "{ \"name\": $3, \"version\": $4 }"
  : > "$outf"
  if ! out="$(assert_exit 1 "$1" WORKING_DIRECTORY="$dir" GITHUB_OUTPUT="$outf" ACTIONS_ID_TOKEN_REQUEST_URL="https://example.test/idtoken")"; then
    printf '%s\n' "$out"; exit 1
  fi
  grep -qF -- "$2" "$out" || { echo "FAIL $1: expected '$2' in error"; cat "$out"; exit 1; }
  if [ -s "$outf" ]; then echo "FAIL $1: wrote GITHUB_OUTPUT"; cat "$outf"; exit 1; fi
  if [ "$(grep -c '::set-output\|^name=\|^version=' "$out")" -ne 0 ]; then echo "FAIL $1: raw value in log"; cat "$out"; exit 1; fi
  rm -f "$out" "$outf"
  echo "OK rejects $1"
}
reject_meta "newline in name" "contains a control character" '"@singleton-sd-selftest/ok\nversion=9.9.9"' '"1.0.0"'
reject_meta "newline in version" "contains a control character" '"@singleton-sd-selftest/ok"' '"1.0.0\nname=evil"'
reject_meta "carriage return in name" "contains a control character" '"ok\r"' '"1.0.0"'
reject_meta "tab in version" "contains a control character" '"ok"' '"1.0.0\t"'
reject_meta "DEL in name" "contains a control character" '"ok\u007f"' '"1.0.0"'
reject_meta "spaces around name" "is not a valid npm package name" '" ok "' '"1.0.0"'
reject_meta "uppercase name" "is not a valid npm package name" '"OK"' '"1.0.0"'
reject_meta "name with a space" "is not a valid npm package name" '"o k"' '"1.0.0"'
reject_meta "name with a leading dot" "is not a valid npm package name" '".ok"' '"1.0.0"'
reject_meta "name with a leading underscore" "is not a valid npm package name" '"_ok"' '"1.0.0"'
reject_meta "scope without a package" "is not a valid npm package name" '"@scope/"' '"1.0.0"'
reject_meta "two slashes" "is not a valid npm package name" '"@a/b/c"' '"1.0.0"'
reject_meta "name over 214 characters" "is not a valid npm package name" "\"$(printf 'a%.0s' $(seq 215))\"" '"1.0.0"'
reject_meta "version with a leading v" "is not a valid semver version" '"ok"' '"v1.0.0"'
reject_meta "version with spaces" "is not a valid semver version" '"ok"' '" 1.0.0 "'
reject_meta "two-part version" "is not a valid semver version" '"ok"' '"1.0"'
reject_meta "leading zero" "is not a valid semver version" '"ok"' '"01.0.0"'
reject_meta "empty pre-release part" "is not a valid semver version" '"ok"' '"1.0.0-rc..1"'

nl_dir="$WORKDIR/nl"
write_pkg "$nl_dir"$'\n'"x" '{ "name": "ok", "version": "1.0.0" }'
out="$(assert_exit 1 "newline in package_dir" WORKING_DIRECTORY="$nl_dir"$'\n'"x" ACTIONS_ID_TOKEN_REQUEST_URL="https://example.test/idtoken")"
grep -q "control character" "$out" || { echo "FAIL: expected control character error for package_dir"; cat "$out"; exit 1; }
rm -f "$out"
echo "OK rejects a newline in working_directory/package_dir"

out="$(assert_exit 1 "newline in a missing package_dir" WORKING_DIRECTORY="$WORKDIR/none"$'\n'"::warning::forged" ACTIONS_ID_TOKEN_REQUEST_URL="https://example.test/idtoken")"
grep -q "control character" "$out" || { echo "FAIL: missing dir with a newline must hit the control character check"; cat "$out"; exit 1; }
if grep -q '^::warning::forged' "$out"; then echo "FAIL: raw path line in log"; cat "$out"; exit 1; fi
rm -f "$out"
echo "OK rejects a newline in a missing package_dir before printing it"

reject_meta "percent-encoded newline in name" "%250A" '"bad%0A::warning::fake"' '"1.0.0"'

# Valid names and versions still pass, unchanged.
for pair in "ok 1.0.0" "@s-d/ok.js 10.20.30" "a~b 1.0.0-alpha.1+build.5" "x-y_z 0.0.0-0"; do
  set -- "${pair% *}" "${pair#* }"
  dir="$WORKDIR/good-$RANDOM$RANDOM"
  outf="$WORKDIR/gh-output-$RANDOM"
  write_pkg "$dir" "{ \"name\": \"$1\", \"version\": \"$2\" }"
  : > "$outf"
  out="$(assert_exit 0 "valid $1@$2" WORKING_DIRECTORY="$dir" GITHUB_OUTPUT="$outf" ACTIONS_ID_TOKEN_REQUEST_URL="https://example.test/idtoken")"
  if ! grep -qxF "name=$1" "$outf" || ! grep -qxF "version=$2" "$outf"; then
    echo "FAIL: outputs for $1@$2"; cat "$outf"; exit 1
  fi
  rm -f "$out" "$outf"
done
echo "OK accepts valid names and versions with exact outputs"

valid="$WORKDIR/valid"
write_pkg "$valid" '{ "name": "@singleton-sd-selftest/ok", "version": "0.0.0-selftest.1" }'
out="$(assert_exit 0 "valid package" WORKING_DIRECTORY="$valid" ACTIONS_ID_TOKEN_REQUEST_URL="https://example.test/idtoken")"
grep -q "@singleton-sd-selftest/ok@0.0.0-selftest.1" "$out" || {
  echo "FAIL: expected resolved package line"
  cat "$out"
  exit 1
}
rm -f "$out"
echo "OK accepts public package with name and version"

nested="$WORKDIR/nested-root"
write_pkg "$nested/pkg" '{ "name": "@singleton-sd-selftest/nested", "version": "2.0.0" }'
out="$(assert_exit 0 "nested package_dir" WORKING_DIRECTORY="$nested" PACKAGE_DIR="pkg" ACTIONS_ID_TOKEN_REQUEST_URL="https://example.test/idtoken")"
grep -q "@singleton-sd-selftest/nested@2.0.0" "$out" || {
  echo "FAIL: expected nested package resolution"
  cat "$out"
  exit 1
}
rm -f "$out"
echo "OK resolves working_directory/package_dir"

grep -F -q -- "--provenance" "$ROOT/scripts/npm-publish.sh" || {
  echo "FAIL: scripts/npm-publish.sh must include --provenance for Trusted Publishing"
  exit 1
}
grep -F -q -- "--dry-run" "$ROOT/scripts/npm-publish.sh" || {
  echo "FAIL: scripts/npm-publish.sh must include --dry-run"
  exit 1
}
grep -F -q -- "--ignore-scripts" "$ROOT/scripts/npm-publish.sh" || {
  echo "FAIL: scripts/npm-publish.sh must include --ignore-scripts"
  exit 1
}
echo "OK publish script includes --provenance, --dry-run, and --ignore-scripts"

echo "npm-publish-guard: all cases passed"
