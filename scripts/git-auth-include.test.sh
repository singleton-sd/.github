#!/usr/bin/env bash
# Tests for git-auth-include.sh (.github#177). Sources the helper, then runs
# real git through a wrapper that logs every command line against a local
# HTTP server that logs the Authorization headers it gets. Checks the token
# and header never appear in argv or .git/config, git sends exactly one
# header (a stale one in .git/config is dropped), existing GIT_CONFIG_*
# entries stay, the 0600 file is gone when the shell exits, and bad input
# fails. Then a policy check over every workflow and action: no run: line
# puts an auth header on a git command line or into .git/config.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HELPER="$ROOT/scripts/git-auth-include.sh"
tmp="$(mktemp -d)"
server_pid=""
cleanup() {
  [ -z "$server_pid" ] || kill "$server_pid" 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT
REAL_GIT="$(command -v git)"
while read -r v; do unset "$v"; done < <(compgen -e | grep '^GIT_CONFIG_' || true)
export GIT_CONFIG_NOSYSTEM=1 HOME="$tmp/home" GIT_TERMINAL_PROMPT=0
mkdir -p "$HOME" "$tmp/bin" "$tmp/runner"
git config --global user.name test
git config --global user.email test@example.com
git config --global init.defaultBranch main

TOKEN_VALUE="ghs_testtoken0123456789abcdefABCDEF"
AUTH_VALUE="$(printf 'x-access-token:%s' "$TOKEN_VALUE" | base64 -w0)"
STALE_VALUE="$(printf 'x-access-token:%s' stale | base64 -w0)"

# HTTP server: logs each request's Authorization headers (count|values), answers 404.
cat >"$tmp/server.py" <<'PY'
import http.server, sys
log = sys.argv[1]
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        values = self.headers.get_all("Authorization") or []
        with open(log, "a", encoding="utf-8") as f:
            f.write(f"{len(values)}|{'|'.join(values)}\n")
        self.send_response(404)
        self.end_headers()
    def log_message(self, *args):
        pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
with open(log + ".port", "w", encoding="utf-8") as f:
    f.write(str(s.server_port))
s.serve_forever()
PY
python3 -I "$tmp/server.py" "$tmp/http.log" &
server_pid=$!
for _ in $(seq 1 50); do [ -s "$tmp/http.log.port" ] && break; sleep 0.1; done
[ -s "$tmp/http.log.port" ] || { echo "FAIL: test server did not start"; exit 1; }
SERVER="http://127.0.0.1:$(cat "$tmp/http.log.port")"

cat >"$tmp/bin/git" <<WRAP
#!/usr/bin/env bash
(IFS='|'; printf 'argv|%s\n' "\$*") >>"$tmp/argv.log"
exec "$REAL_GIT" "\$@"
WRAP
chmod +x "$tmp/bin/git"

# A checkout whose .git/config still holds a stale header (an older run).
git init -q "$tmp/repo"
"$REAL_GIT" -C "$tmp/repo" config --local "http.${SERVER}/.extraheader" "AUTHORIZATION: basic ${STALE_VALUE}"

fail_test() {
  echo "FAIL: $1"
  for f in out argv.log http.log state; do echo "--- $f"; cat "$tmp/$f" 2>/dev/null || true; done
  exit 1
}

# run_case <VAR=value...>: sources the helper in a fresh bash, runs
# git ls-remote against the server, records state; sets $got.
run_case() {
  : >"$tmp/argv.log"
  : >"$tmp/http.log"
  : >"$tmp/state"
  set +e
  # shellcheck disable=SC2016 # single quotes on purpose: the inner bash expands these, not this shell
  (cd "$tmp/repo" && env PATH="$tmp/bin:$PATH" RUNNER_TEMP="$tmp/runner" GITHUB_SERVER_URL="$SERVER" "$@" \
    bash -c '
      set -euo pipefail
      . "$1"
      state="$2"
      [ -z "${GIT_AUTH_TOKEN+x}" ] || echo "token still set" >>"$state"
      for ((i = 0; i < GIT_CONFIG_COUNT; i++)); do
        k="GIT_CONFIG_KEY_$i"; v="GIT_CONFIG_VALUE_$i"
        printf "cfg|%s|%s\n" "${!k}" "${!v}" >>"$state"
        if [ "${!k}" = include.path ]; then stat -c "mode|%a" "${!v}" >>"$state"; echo "path|${!v}" >>"$state"; fi
      done
      git ls-remote "${GITHUB_SERVER_URL}/singleton-sd/example.git" >/dev/null 2>&1 || true
    ' _ "$HELPER" "$tmp/state") >"$tmp/out" 2>&1
  got=$?
  set -e
}

no_secret_in_argv() {
  if grep -F -q -e "$TOKEN_VALUE" -e "$AUTH_VALUE" -e extraheader -e AUTHORIZATION "$tmp/argv.log"; then
    fail_test "$1: token or auth header on a git command line"
  fi
}

# 1. Header sent once through the include; stale .git/config header dropped.
run_case GIT_AUTH_TOKEN="$TOKEN_VALUE" GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null
[ "$got" -eq 0 ] || fail_test "include: exit $got"
[ -s "$tmp/http.log" ] || fail_test "include: git made no request"
while IFS= read -r req; do
  [ "$req" = "1|basic ${AUTH_VALUE}" ] || [ "$req" = "1|Basic ${AUTH_VALUE}" ] ||
    fail_test "include: request did not carry exactly the App header: ${req}"
done <"$tmp/http.log"
no_secret_in_argv "include"
[ "$(grep -m1 '^cfg|' "$tmp/state")" = "cfg|core.hooksPath|/dev/null" ] || fail_test "include: existing entry not kept first"
grep -q "^cfg|include.path|$tmp/runner/git-auth\." "$tmp/state" || fail_test "include: not appended at index 1"
grep -x -q 'mode|600' "$tmp/state" || fail_test "include: auth file is not 0600"
grep -q "token still set" "$tmp/state" && fail_test "include: GIT_AUTH_TOKEN still set after sourcing"
path="$(sed -n 's/^path|//p' "$tmp/state")"
[ -n "$path" ] && [ ! -e "$path" ] || fail_test "include: auth file not removed on exit"
[ -z "$(ls -A "$tmp/runner")" ] || fail_test "include: files left in RUNNER_TEMP"
grep -F -q "::add-mask::${AUTH_VALUE}" "$tmp/out" || fail_test "include: header not masked"
if grep -F -q -e "$AUTH_VALUE" -e "$TOKEN_VALUE" "$tmp/repo/.git/config"; then
  fail_test "include: header written to .git/config"
fi
echo "OK one header, only from the 0600 include; stale .git/config header dropped; file removed"

# 2. No prior GIT_CONFIG entries; GITHUB_SERVER_URL with a trailing slash.
run_case GIT_AUTH_TOKEN="$TOKEN_VALUE" GITHUB_SERVER_URL="${SERVER}/"
[ "$got" -eq 0 ] || fail_test "count 0: exit $got"
[ "$(grep -m1 '^cfg|' "$tmp/state" | cut -d'|' -f2)" = include.path ] || fail_test "count 0: include not at index 0"
grep -q "^1|[Bb]asic ${AUTH_VALUE}\$" "$tmp/http.log" || fail_test "count 0: header not sent"
no_secret_in_argv "count 0"
echo "OK no prior GIT_CONFIG entries, server URL with a trailing slash"

# 3. Bad input fails before any git call, with one encoded error line.
run_case GIT_AUTH_TOKEN="$TOKEN_VALUE" GIT_CONFIG_COUNT='2 ' GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null
{ [ "$got" -ne 0 ] && grep -q "^::error::GIT_CONFIG_COUNT is not a number: '2 '" "$tmp/out"; } || fail_test "bad count accepted"
[ -s "$tmp/argv.log" ] && fail_test "bad count: git ran"
run_case GIT_AUTH_TOKEN="$TOKEN_VALUE" GIT_CONFIG_COUNT=01 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null
if ! { [ "$got" -eq 0 ] && grep -q "^cfg|include.path|" "$tmp/state" && grep -q "^1|[Bb]asic ${AUTH_VALUE}\$" "$tmp/http.log"; }; then
  fail_test "count with a leading zero: include not at index 1"
fi
echo "OK a bad GIT_CONFIG_COUNT fails; a leading zero is read as decimal"
run_case GIT_AUTH_TOKEN=
{ [ "$got" -ne 0 ] && grep -q '^::error::GIT_AUTH_TOKEN is empty' "$tmp/out"; } || fail_test "empty token accepted"
[ -s "$tmp/argv.log" ] && fail_test "empty token: git ran"
run_case GIT_AUTH_TOKEN="$TOKEN_VALUE" RUNNER_TEMP="$tmp/missing"
{ [ "$got" -ne 0 ] && grep -q '^::error::RUNNER_TEMP is not set' "$tmp/out"; } || fail_test "missing RUNNER_TEMP accepted"
[ -z "$(ls -A "$tmp/runner")" ] || fail_test "bad input: files left in RUNNER_TEMP"
echo "OK empty token and missing RUNNER_TEMP fail before git runs"

# 4. Source check: the token and the header reach only builtins and base64's stdin.
# shellcheck disable=SC2016 # literal source lines, not expansions
allowed=(
  '[ -n "${GIT_AUTH_TOKEN:-}" ] || git_auth_include_fail "GIT_AUTH_TOKEN is empty: no token for git."'
  "git_auth_value=\"\$(printf 'x-access-token:%s' \"\${GIT_AUTH_TOKEN}\" | base64 -w0)\""
  'echo "::add-mask::${git_auth_value}"'
  '"${git_auth_host}" "${git_auth_value}" >"${git_auth_cfg}"'
)
while IFS= read -r line; do
  ok=0
  for a in "${allowed[@]}"; do [ "$line" = "$a" ] && ok=1; done
  [ "$ok" = 1 ] || { echo "FAIL source: token or header used outside the allowed lines: ${line}"; exit 1; }
done < <(grep -E '\$\{?(GIT_AUTH_TOKEN|git_auth_value)([^A-Za-z0-9_]|$)' "$HELPER" | sed 's/^[[:space:]]*//')
echo "OK the token reaches only builtins and base64's stdin"

# 5. Policy over every workflow and action, and the two callers of the helper.
python3 -I - "$ROOT" <<'PY'
import glob
import os
import re
import sys

import yaml

root = sys.argv[1]
# A header value or an extraheader setting on a git command line, or written
# to .git/config. `export GIT_CONFIG_*` lines are shell builtins (env only).
BAD = [
    re.compile(r"extraheader\s*=?\s*[\"']?AUTHORIZATION", re.I),
    re.compile(r"\bgit\b(?![^\n]*--unset)[^\n]*\bconfig\b[^\n]*extraheader", re.I),
    re.compile(r"-c\s+[\"']?http[^\s\"']*extraheader", re.I),
    re.compile(r"--config-env|GIT_CONFIG_PARAMETERS"),
]
ENV_ONLY = re.compile(r"^export\s+\"?GIT_CONFIG_(KEY|VALUE)_\w+=")
# lib-publish.yml's `tag` job moves to env-only auth in .github#172 (open
# when this check landed). Remove this entry once it merges (.github#177).
PENDING = {
    ("lib-publish.yml", 'git config --local http.https://github.com/.extraheader "AUTHORIZATION: basic ${encoded}"'),
}

def runs(doc):
    jobs = (doc or {}).get("jobs") or {}
    for job_id, job in jobs.items():
        for step in (job or {}).get("steps") or []:
            yield job_id, step
    runs_block = (doc or {}).get("runs") or {}
    for step in runs_block.get("steps") or []:
        yield "composite", step

errors = []
files = sorted(glob.glob(os.path.join(root, ".github/workflows/*.yml")))
files += sorted(glob.glob(os.path.join(root, "actions/**/action.yml"), recursive=True))
files += sorted(glob.glob(os.path.join(root, "workflow-templates/*.yml")))
for path in files:
    with open(path, encoding="utf-8") as f:
        doc = yaml.safe_load(f)
    name = os.path.basename(path)
    for job_id, step in runs(doc):
        # Backslash-continued lines are joined, so a split git command is one line.
        for line in re.sub(r"\\\n\s*", " ", step.get("run") or "").splitlines():
            line = line.strip()
            if ENV_ONLY.match(line) or (name, line) in PENDING:
                continue
            # One command at a time, so an `--unset` elsewhere on the line hides nothing.
            if any(p.search(part) for part in re.split(r";|&&|\|\|", line) for p in BAD):
                errors.append(f"{os.path.relpath(path, root)} / {job_id} / {step.get('name')}: {line}")

def step_by(path, job, pred):
    with open(os.path.join(root, path), encoding="utf-8") as f:
        doc = yaml.safe_load(f)
    found = [s for s in doc["jobs"][job]["steps"] if pred(s)]
    if len(found) != 1:
        errors.append(f"{path}: no single matching step in job {job}")
        return None
    return found[0]

for path, job, pred in (
    (".github/workflows/release-version.yml", "push", lambda s: s.get("id") == "push"),
    (".github/workflows/assets-publish.yml", "pages", lambda s: s.get("name") == "Update gh-pages"),
):
    step = step_by(path, job, pred)
    if step is None:
        continue
    env = step.get("env") or {}
    run = step.get("run") or ""
    if env.get("GIT_AUTH_TOKEN") != "${{ steps.app-token.outputs.token }}":
        errors.append(f"{path}: {step.get('name')} does not pass the App token as GIT_AUTH_TOKEN")
    if ". .github-workflows-src/scripts/git-auth-include.sh" not in run:
        errors.append(f"{path}: {step.get('name')} does not source scripts/git-auth-include.sh")
    for bad in ("GH_TOKEN", "x-access-token", "AUTHORIZATION", "extraheader"):
        if bad in run or bad in env:
            errors.append(f"{path}: {step.get('name')} still uses {bad}")

if errors:
    for e in errors:
        print(f"FAIL policy: {e}")
    sys.exit(1)
PY
echo "OK no workflow or action puts an auth header on a git command line or in .git/config"

echo "git-auth-include: all cases passed"
