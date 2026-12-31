#!/usr/bin/env bash
# Tests for template-version-check.sh (.github#60) with fixture files.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

sha="0123456789abcdef0123456789abcdef01234567"
tpl="singleton-sd/react-app-template"
marker='UNSET: replace with the react-app-template commit SHA this repo was created from (README "Use this template" step 3)'
pass=0

# check desc expected-status repo template content|-|@missing [grep]
check() {
  local desc="$1" want="$2" repo="$3" template="$4" content="$5" pattern="${6:-}" st=0
  rm -rf "$tmp/app" && mkdir -p "$tmp/app/sub"
  case "$content" in
    @missing) ;;
    @dir) mkdir "$tmp/app/sub/.template-version" ;;
    @link) printf '%s\n' "$sha" > "$tmp/target" && ln -s "$tmp/target" "$tmp/app/sub/.template-version" ;;
    *) printf '%b' "$content" > "$tmp/app/sub/.template-version" ;;
  esac
  (cd "$tmp/app" && GITHUB_REPOSITORY="$repo" TEMPLATE_REPO="$template" WORKING_DIRECTORY=sub \
    bash "$here/template-version-check.sh") > "$tmp/out" 2>&1 || st=$?
  if [ "$st" -ne "$want" ]; then echo "FAIL: $desc (exit $st)"; cat "$tmp/out"; exit 1; fi
  if [ -n "$pattern" ] && ! grep -q -- "$pattern" "$tmp/out"; then echo "FAIL: $desc (output)"; cat "$tmp/out"; exit 1; fi
  pass=$((pass + 1))
}

# Off by default: nothing is read, even a missing file passes.
check "input empty, file missing" 0 singleton-sd/foo-fe "" @missing "not checked"
check "input empty, UNSET elsewhere" 0 singleton-sd/foo-fe "" "${marker}\n" "not checked"

# The template itself may keep the marker.
check "template keeps UNSET" 0 "$tpl" "$tpl" "${marker}\n" "UNSET marker in the template itself"
check "template, bare UNSET" 0 "$tpl" "$tpl" "UNSET\n"
check "template, repo name case differs" 0 Singleton-SD/React-App-Template "$tpl" "${marker}\n"
check "template with a SHA" 0 "$tpl" "$tpl" "${sha}\n"

# A created repo needs the SHA.
check "created repo still UNSET" 1 singleton-sd/foo-fe "$tpl" "${marker}\n" "UNSET marker"
check "created repo UNSET names the README step" 1 singleton-sd/foo-fe "$tpl" "UNSET\n" "Use this template"
check "created repo with SHA" 0 singleton-sd/foo-fe "$tpl" "${sha}\n" "OK .template-version: ${sha}"
check "SHA without newline" 0 singleton-sd/foo-fe "$tpl" "${sha}"
check "SHA with CRLF and spaces" 0 singleton-sd/foo-fe "$tpl" "  ${sha} \r\n\n"
check "missing file" 1 singleton-sd/foo-fe "$tpl" @missing "is missing"
check "directory instead of file" 1 singleton-sd/foo-fe "$tpl" @dir "is missing"
check "symlink refused" 1 singleton-sd/foo-fe "$tpl" @link "is missing"
check "empty file" 1 singleton-sd/foo-fe "$tpl" "" "is empty"
check "whitespace only" 1 singleton-sd/foo-fe "$tpl" "  \n\n" "is empty"
check "uppercase SHA" 1 singleton-sd/foo-fe "$tpl" "$(tr 'a-f' 'A-F' <<< "$sha")\n" "40-character lowercase"
check "short SHA" 1 singleton-sd/foo-fe "$tpl" "${sha:0:12}\n" "40-character"
check "41 characters" 1 singleton-sd/foo-fe "$tpl" "${sha}0\n" "40-character"
check "over 4 KiB, SHA first" 1 singleton-sd/foo-fe "$tpl" "${sha}\n$(printf '%5000s' '')\nextra\n" "bytes"
check "SHA plus a second line" 1 singleton-sd/foo-fe "$tpl" "${sha}\nextra\n" "40-character"
check "UNSETTLED is not the marker" 1 "$tpl" "$tpl" "UNSETTLED\n" "40-character"
check "marker not on the first line" 1 "$tpl" "$tpl" "note\nUNSET\n" "40-character"
check "other repo with a similar name" 1 singleton-sd/react-app-template-2 "$tpl" "UNSET\n" "UNSET marker"

# More lines after the first (.github#491): the result must not depend on a
# pipe to head, which can close first. A head that always fails stands in.
mkdir "$tmp/bin"
printf '#!/bin/sh\nexit 1\n' > "$tmp/bin/head"
chmod +x "$tmp/bin/head"
long="$(printf 'x\\n%.0s' $(seq 1 1500))"
old_path="$PATH"
PATH="$tmp/bin:$PATH"
check "many lines after a SHA" 1 singleton-sd/foo-fe "$tpl" "${sha}\n${long}" "40-character"
check "many lines after the marker, template" 0 "$tpl" "$tpl" "UNSET\n${long}" "UNSET marker in the template itself"
check "many lines after the marker, copy" 1 singleton-sd/foo-fe "$tpl" "UNSET\n${long}" "UNSET marker"
PATH="$old_path"

# The input itself is validated.
for bad in "react-app-template" "a/b/c" "a b/c" "a/b;id" "/x"; do
  check "bad input '${bad}'" 1 singleton-sd/foo-fe "$bad" "${sha}\n" "owner/repo"
done

echo "template-version-check: ${pass} checks passed"
