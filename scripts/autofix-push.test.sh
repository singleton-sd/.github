#!/usr/bin/env bash
# Tests for autofix-push.sh (.github#145): pushes to a local bare repo with
# real git through a wrapper that logs every git command line, and checks
# the token and auth header never appear in argv, git still sees the header
# through the included 0600 file, existing GIT_CONFIG_* entries stay, and
# the file is gone afterwards. Also checks autofix.yml's Push step.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/autofix-push.sh"
WORKFLOW="$ROOT/.github/workflows/autofix.yml"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
REAL_GIT="$(command -v git)"
# Start with no GIT_CONFIG_* entries from the host (cases set their own).
while read -r v; do unset "$v"; done < <(compgen -e | grep '^GIT_CONFIG_' || true)
export GIT_CONFIG_NOSYSTEM=1 HOME="$tmp/home"
mkdir -p "$HOME" "$tmp/bin" "$tmp/runner"
git config --global user.name test
git config --global user.email test@example.com
git config --global init.defaultBranch main

TOKEN_VALUE="ghs_testtoken0123456789abcdefABCDEF"
AUTH_VALUE="$(printf 'x-access-token:%s' "$TOKEN_VALUE" | base64 -w0)"
HOST="https://github.com"

# Wrapper: log argv (one line per call, args joined by |), and on push also
# log what git resolves for the header, the included file's mode, and
# whether TOKEN is still in the environment.
cat >"$tmp/bin/git" <<WRAP
#!/usr/bin/env bash
(IFS='|'; printf 'argv|%s\n' "\$*") >>"$tmp/argv.log"
if [ "\${1:-}" = push ]; then
  "$REAL_GIT" config --get-all "http.${HOST}/.extraheader" >>"$tmp/seen.log" 2>&1 || echo "no header" >>"$tmp/seen.log"
  # What git-remote-https applies for a github.com remote (URL matching).
  "$REAL_GIT" config --get-urlmatch http.extraheader "${HOST}/singleton-sd/example" 2>/dev/null |
    sed 's/^/urlmatch|/' >>"$tmp/seen.log" || true
  for ((i = 0; i < \${GIT_CONFIG_COUNT:-0}; i++)); do
    k="GIT_CONFIG_KEY_\$i"; v="GIT_CONFIG_VALUE_\$i"
    printf 'cfg|%s|%s\n' "\${!k}" "\${!v}" >>"$tmp/seen.log"
    if [ "\${!k}" = include.path ]; then stat -c 'mode|%a' "\${!v}" >>"$tmp/seen.log"; echo "\${!v}" >"$tmp/authcfg.path"; fi
  done
  [ -z "\${TOKEN+x}" ] || echo "TOKEN in env" >>"$tmp/seen.log"
fi
exec "$REAL_GIT" "\$@"
WRAP
chmod +x "$tmp/bin/git"

# origin with main; the caller checkout is one commit ahead on "feature".
git init -q --bare "$tmp/origin.git"
git init -q "$tmp/seed"
(cd "$tmp/seed" && echo a >a.txt && git add a.txt && git commit -qm base &&
  git push -q "$tmp/origin.git" main main:feature)

caller_n=0
new_caller() {
  caller_n=$((caller_n + 1))
  rm -rf "$tmp/caller"
  git clone -q "$tmp/origin.git" "$tmp/caller"
  (cd "$tmp/caller" && git checkout -q feature && echo "fixed ${caller_n}" >a.txt &&
    git commit -qam 'style: autofix lint and format')
}

# run_push <VAR=value...>: sets $got; output in $tmp/out.
run_push() {
  : >"$tmp/argv.log"
  : >"$tmp/seen.log"
  : >"$tmp/gh_out"
  rm -f "$tmp/authcfg.path"
  set +e
  (cd "$tmp/caller" && env PATH="$tmp/bin:$PATH" GITHUB_OUTPUT="$tmp/gh_out" \
    RUNNER_TEMP="$tmp/runner" "$@" bash "$SCRIPT") >"$tmp/out" 2>&1
  got=$?
  set -e
}

fail_test() {
  echo "FAIL: $1"
  for f in out argv.log seen.log gh_out; do echo "--- $f"; cat "$tmp/$f"; done
  exit 1
}

no_secret_in_argv() {
  if grep -F -q -e "$TOKEN_VALUE" -e "$AUTH_VALUE" -e extraheader -e AUTHORIZATION "$tmp/argv.log"; then
    fail_test "$1: token or auth header on a git command line"
  fi
}

runner_temp_clean() {
  if [ -n "$(ls -A "$tmp/runner")" ]; then
    ls -la "$tmp/runner"
    fail_test "$1: files left in RUNNER_TEMP"
  fi
}

# 1. Push succeeds.
new_caller
want_sha="$(git -C "$tmp/caller" rev-parse HEAD)"
run_push TOKEN="$TOKEN_VALUE" HEAD_REF=feature GIT_CONFIG_COUNT=1 \
  GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null
[ "$got" -eq 0 ] || fail_test "push: exit $got"
[ "$(git -C "$tmp/origin.git" rev-parse feature)" = "$want_sha" ] || fail_test "push: origin feature not moved"
{ grep -x -q "pushed=true" "$tmp/gh_out" && grep -x -q "sha=${want_sha}" "$tmp/gh_out"; } || fail_test "push: outputs"
grep -q '^argv|push|origin|HEAD:refs/heads/feature$' "$tmp/argv.log" || fail_test "push: unexpected push command"
no_secret_in_argv "push"
grep -x -q "AUTHORIZATION: basic ${AUTH_VALUE}" "$tmp/seen.log" || fail_test "push: git does not see the header through the include"
grep -x -q "urlmatch|AUTHORIZATION: basic ${AUTH_VALUE}" "$tmp/seen.log" || fail_test "push: header not applied to a github.com URL"
[ "$(grep -c '^AUTHORIZATION' "$tmp/seen.log")" = 1 ] || fail_test "push: header seen more than once"
[ "$(grep -c '^urlmatch|' "$tmp/seen.log")" = 1 ] || fail_test "push: more than one header for a github.com URL"
grep -x -q 'cfg|core.hooksPath|/dev/null' "$tmp/seen.log" || fail_test "push: existing GIT_CONFIG entry dropped"
grep -q "^cfg|include.path|$tmp/runner/" "$tmp/seen.log" || fail_test "push: include not appended at index 1"
[ "$(grep -m1 "^cfg|" "$tmp/seen.log")" = "cfg|core.hooksPath|/dev/null" ] || fail_test "push: existing entry not kept first"
grep -x -q 'mode|600' "$tmp/seen.log" || fail_test "push: auth file is not 0600"
grep -q "TOKEN in env" "$tmp/seen.log" && fail_test "push: TOKEN still in git's environment"
[ ! -e "$(cat "$tmp/authcfg.path")" ] || fail_test "push: auth file not removed"
runner_temp_clean "push"
grep -F -q "::add-mask::${AUTH_VALUE}" "$tmp/out" || fail_test "push: auth not masked"
echo "OK push: header only in the 0600 include, never in argv; file removed"

# 2. No existing GIT_CONFIG_COUNT: include at index 0.
new_caller
run_push TOKEN="$TOKEN_VALUE" HEAD_REF=feature
[ "$got" -eq 0 ] || fail_test "count 0: exit $got"
[ "$(grep -m1 "^cfg|" "$tmp/seen.log" | cut -d"|" -f2)" = include.path ] || fail_test "count 0: include not at index 0"
no_secret_in_argv "count 0"
echo "OK no prior GIT_CONFIG entries"

# 2b. GITHUB_SERVER_URL with a trailing slash: same header section.
new_caller
run_push TOKEN="$TOKEN_VALUE" HEAD_REF=feature GITHUB_SERVER_URL="${HOST}/"
[ "$got" -eq 0 ] || fail_test "server url slash: exit $got"
grep -x -q "urlmatch|AUTHORIZATION: basic ${AUTH_VALUE}" "$tmp/seen.log" || fail_test "server url slash: header not applied"
no_secret_in_argv "server url slash"
echo "OK GITHUB_SERVER_URL with a trailing slash"

# 3. Branch moved: rejected as non-fast-forward, notice, pushed=false, exit 0.
new_caller
git clone -q -b feature "$tmp/origin.git" "$tmp/mover"
(cd "$tmp/mover" && echo moved >m.txt && git add m.txt && git commit -qm moved && git push -q origin HEAD:feature)
moved="$(git -C "$tmp/origin.git" rev-parse feature)"
run_push TOKEN="$TOKEN_VALUE" HEAD_REF=feature
[ "$got" -eq 0 ] || fail_test "moved: exit $got"
grep -x -q "pushed=false" "$tmp/gh_out" || fail_test "moved: pushed=false missing"
grep -q '^::notice::feature moved while autofix ran' "$tmp/out" || fail_test "moved: notice missing"
[ "$(git -C "$tmp/origin.git" rev-parse feature)" = "$moved" ] || fail_test "moved: origin changed (force?)"
no_secret_in_argv "moved"
runner_temp_clean "moved"
echo "OK branch moved: nothing pushed, no force"

# 4. Remote rejects (hook): error, exit 1, file removed.
new_caller
mkdir -p "$tmp/origin.git/hooks"
printf '#!/bin/sh\necho "denied by hook" >&2\nexit 1\n' >"$tmp/origin.git/hooks/pre-receive"
chmod +x "$tmp/origin.git/hooks/pre-receive"
run_push TOKEN="$TOKEN_VALUE" HEAD_REF=feature
[ "$got" -ne 0 ] || fail_test "remote rejected: exit 0"
grep -q '^::error::push to feature failed' "$tmp/out" || fail_test "remote rejected: error missing"
[ -s "$tmp/gh_out" ] && fail_test "remote rejected: wrote outputs"
no_secret_in_argv "remote rejected"
runner_temp_clean "remote rejected"
rm -f "$tmp/origin.git/hooks/pre-receive"
echo "OK remote rejection fails and cleans up"

# 5. Input checks.
new_caller
run_push HEAD_REF=feature
{ [ "$got" -ne 0 ] && grep -q '^::error::TOKEN is empty' "$tmp/out"; } || fail_test "empty token accepted"
run_push TOKEN="$TOKEN_VALUE" HEAD_REF='bad..ref'
{ [ "$got" -ne 0 ] && grep -q '^::error::HEAD_REF is not a valid branch name' "$tmp/out"; } || fail_test "bad ref accepted"
run_push TOKEN="$TOKEN_VALUE" HEAD_REF=$'feature\n::warning::forged'
[ "$got" -ne 0 ] && [ "$(grep -c '^::' "$tmp/out")" = 1 ] || fail_test "newline ref: not one encoded error line"
grep -q '^argv|push' "$tmp/argv.log" && fail_test "input check: push ran"
runner_temp_clean "input checks"
echo "OK empty token and invalid branch fail before any push"

# 5b. Source check: the token and the header reach only builtins and
# base64's stdin. Every line that expands TOKEN or auth must be one of these.
# shellcheck disable=SC2016 # literal source lines, not expansions
allowed=(
  '[ -n "${TOKEN:-}" ] || fail "TOKEN is empty: no token to push with."'
  "auth=\"\$(printf 'x-access-token:%s' \"\${TOKEN}\" | base64 -w0)\""
  'echo "::add-mask::${auth}"'
  "printf '[http \"%s/\"]\\n\\textraheader = AUTHORIZATION: basic %s\\n' \"\$host\" \"\$auth\" >\"\$authcfg\""
)
while IFS= read -r line; do
  ok=0
  for a in "${allowed[@]}"; do [ "$line" = "$a" ] && ok=1; done
  [ "$ok" = 1 ] || { echo "FAIL source: TOKEN or auth used outside the allowed lines: ${line}"; exit 1; }
done < <(grep -E '\$\{?(TOKEN|auth)([^A-Za-z0-9_]|$)' "$SCRIPT" | sed 's/^[[:space:]]*//')
echo "OK the token reaches only builtins and base64's stdin"

# 6. autofix.yml: the Push step runs this script, with the token in env only.
python3 - "$WORKFLOW" <<'PY'
import sys
import yaml

with open(sys.argv[1], encoding="utf-8") as f:
    wf = yaml.safe_load(f)
errors = []
for job_id, job in wf["jobs"].items():
    for step in job.get("steps", []):
        run = step.get("run", "") or ""
        for bad in ("extraheader", "AUTHORIZATION", "${TOKEN}", "$TOKEN", "x-access-token", "GH_TOKEN=", "github.token", "secrets."):
            if bad in run:
                errors.append(f"{job_id} / {step.get('name')}: run line contains {bad!r}")
        if "token" in str(step.get("with", {})).lower() and step.get("uses", "").startswith("actions/checkout"):
            errors.append(f"{job_id} / {step.get('name')}: checkout given a token")
src = [s for s in wf["jobs"]["push"]["steps"]
       if s.get("uses", "").startswith("actions/checkout") and (s.get("with") or {}).get("path") == ".github-workflows-src"]
if len(src) != 1:
    errors.append("push job has no single .github-workflows-src checkout")
else:
    sparse = str((src[0].get("with") or {}).get("sparse-checkout", "") or "")
    if sparse and not any(p.strip().strip("/") in ("scripts", "scripts/autofix-push.sh") for p in sparse.splitlines()):
        errors.append(".github-workflows-src sparse checkout leaves out scripts/autofix-push.sh")
push = [s for s in wf["jobs"]["push"]["steps"] if s.get("id") == "push"]
if len(push) != 1:
    errors.append("push job has no single step with id 'push'")
else:
    run = push[0].get("run", "")
    if "scripts/autofix-push.sh" not in run:
        errors.append("Push step does not run scripts/autofix-push.sh")
    if "TOKEN" not in push[0].get("env", {}):
        errors.append("Push step passes no TOKEN env")
if errors:
    for e in errors:
        print(f"FAIL autofix.yml: {e}")
    sys.exit(1)
PY
echo "OK autofix.yml pushes through the script, no token on a run line"

echo "autofix-push: all cases passed"
