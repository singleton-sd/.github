#!/usr/bin/env bash
# Tests for scripts/db-deploy-gate-wait.sh (singleton-sd/.github#530) with a
# fake gh on PATH. The fake serves canned JSON per API path and applies --jq
# with the real jq, so the script's own jq filters are exercised too.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
S="${ROOT}/scripts/db-deploy-gate-wait.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
REPO="singleton-sd/tenancy-db"
SHA="1111111111111111111111111111111111111111"
HEAD="2222222222222222222222222222222222222222"
URL="https://example.test/tenancy-db/actions/runs/9"
fails=0

mkdir -p "$TMP/bin"
cat >"$TMP/bin/gh" <<'FAKE'
#!/usr/bin/env bash
# Fake gh: gh api <path> [--jq <filter>]. Responses live in
# $FAKE_GH/<path with / ? & = replaced by _>.json. A missing file is HTTP 404.
# $FAKE_GH/fail_stderr + fail_left make the next N calls fail with that stderr.
set -euo pipefail
[ "${1:-}" = api ] || { echo "fake gh: only 'api' is supported" >&2; exit 2; }
shift
path="" filter=""
while [ $# -gt 0 ]; do
  case "$1" in
    --jq) filter="$2"; shift 2 ;;
    -*) echo "fake gh: unsupported flag $1" >&2; exit 2 ;;
    *) path="$1"; shift ;;
  esac
done
echo "$path" >> "$FAKE_GH/calls"
if [ -f "$FAKE_GH/fail_stderr" ]; then
  if [ -f "$FAKE_GH/fail_left" ]; then
    left="$(cat "$FAKE_GH/fail_left")"
    if [ "${left}" -gt 0 ]; then
      echo "$((left - 1))" > "$FAKE_GH/fail_left"
      cat "$FAKE_GH/fail_stderr" >&2
      exit 1
    fi
  else
    cat "$FAKE_GH/fail_stderr" >&2
    exit 1
  fi
fi
file="$FAKE_GH/$(printf '%s' "$path" | tr '/?&=' '____').json"
if [ ! -f "$file" ]; then
  echo "gh: Not Found (HTTP 404)" >&2
  exit 1
fi
if [ -n "$filter" ]; then
  jq -r "$filter" "$file"
else
  cat "$file"
fi
FAKE
chmod +x "$TMP/bin/gh"

runs_path() {
  printf 'repos/%s/actions/workflows/%s/runs?head_sha=%s&event=push&branch=main&per_page=1' \
    "$REPO" "${1:-ci.yml}" "$2"
}

respond() {
  printf '%s' "$3" > "$1/$(printf '%s' "$2" | tr '/?&=' '____').json"
}

run_json() {
  local status="$1" conclusion="$2"
  printf '{"total_count":1,"workflow_runs":[{"status":%s,"conclusion":%s,"html_url":%s}]}' \
    "$(jq -n --arg v "$status" '$v')" \
    "$(jq -n --arg v "$conclusion" 'if $v == "null" then null else $v end')" \
    "$(jq -n --arg v "$URL" '$v')"
}

new_case() {
  local d="$TMP/$1"
  mkdir -p "$d"
  : >"$d/calls"
  : >"$d/github_output"
  : >"$d/summary"
  echo "$d"
}

# run_case <name> <want-exit> <needle> [output-line...]
run_case() {
  local name="$1" want="$2" needle="$3" got=0 line
  shift 3
  local d="$TMP/$name"
  set +e
  env -i PATH="$TMP/bin:$PATH" HOME="$d" LANG=C.UTF-8 TMPDIR="$d" \
    FAKE_GH="$d" GH_TOKEN=fake REPOSITORY="$REPO" SHA="$SHA" \
    WAIT_SECONDS="${WAIT_SECONDS:-1}" SLEEP_SECONDS=0 \
    GITHUB_OUTPUT="$d/github_output" GITHUB_STEP_SUMMARY="$d/summary" \
    bash "$S" >"$d/log" 2>&1
  got=$?
  set -e
  if [ "$got" -ne "$want" ]; then
    echo "FAIL $name: exit $got, want $want"; sed 's/^/  | /' "$d/log"; fails=1; return
  fi
  if ! grep -qF -- "$needle" "$d/log" "$d/summary"; then
    echo "FAIL $name: no '$needle'"; sed 's/^/  | /' "$d/log" "$d/summary"; fails=1; return
  fi
  for line in "$@"; do
    if ! grep -qxF -- "$line" "$d/github_output"; then
      echo "FAIL $name: output '$line' missing"; sed 's/^/  > /' "$d/github_output"; fails=1; return
    fi
  done
  echo "OK $name"
}

d="$(new_case success)"
respond "$d" "$(runs_path ci.yml "$SHA")" "$(run_json completed success)"
run_case success 0 "CI passed on ${SHA}: ${URL}" "passed=true"

d="$(new_case ci-failed)"
respond "$d" "$(runs_path ci.yml "$SHA")" "$(run_json completed failure)"
run_case ci-failed 1 "CI on ${SHA} ended failure" 

d="$(new_case cancelled-newer)"
respond "$d" "$(runs_path ci.yml "$SHA")" "$(run_json completed cancelled)"
respond "$d" "repos/${REPO}/commits/main" "{\"sha\":\"${HEAD}\"}"
respond "$d" "$(runs_path ci.yml "$HEAD")" '{"total_count":1,"workflow_runs":[{"status":"queued","conclusion":null,"html_url":""}]}'
run_case cancelled-newer 0 "was cancelled and main has moved on to ${HEAD}" "passed=false"

d="$(new_case cancelled-no-newer)"
respond "$d" "$(runs_path ci.yml "$SHA")" "$(run_json completed cancelled)"
respond "$d" "repos/${REPO}/commits/main" "{\"sha\":\"${HEAD}\"}"
respond "$d" "$(runs_path ci.yml "$HEAD")" '{"total_count":0,"workflow_runs":[]}'
run_case cancelled-no-newer 1 "CI on ${SHA} ended cancelled"

d="$(new_case cancelled-same-head)"
respond "$d" "$(runs_path ci.yml "$SHA")" "$(run_json completed cancelled)"
respond "$d" "repos/${REPO}/commits/main" "{\"sha\":\"${SHA}\"}"
run_case cancelled-same-head 1 "CI on ${SHA} ended cancelled"

d="$(new_case http-404)"
run_case http-404 1 "GitHub API refused"
if [ "$(wc -l < "$d/calls")" -ne 1 ]; then
  echo "FAIL http-404: expected one API call, got $(wc -l < "$d/calls")"
  fails=1
else
  echo "OK http-404 single call"
fi
if grep -q '^passed=true' "$d/github_output"; then
  echo "FAIL http-404: passed=true"; fails=1
fi

# 403 rate limit, 429 and 500: retry until the time limit, then "did not finish".
for kind in "403-rate:HTTP 403: API rate limit exceeded" "429:HTTP 429 Too Many Requests" "500:HTTP 500 Internal Server Error"; do
  name="${kind%%:*}"
  stderr="${kind#*:}"
  d="$(new_case "$name")"
  printf 'gh: %s\n' "$stderr" >"$d/fail_stderr"
  WAIT_SECONDS=1 run_case "$name" 1 "CI on ${SHA} did not finish within 85 minutes"
  calls="$(wc -l < "$d/calls")"
  if [ "$calls" -lt 2 ]; then
    echo "FAIL $name: expected retries, got ${calls} call(s)"
    fails=1
  else
    echo "OK $name retried ${calls} times"
  fi
done

# 403 without "rate limit" is a hard 4xx: fail at once.
d="$(new_case 403-forbidden)"
printf 'gh: HTTP 403 Forbidden\n' >"$d/fail_stderr"
run_case 403-forbidden 1 "GitHub API refused"
if [ "$(wc -l < "$d/calls")" -ne 1 ]; then
  echo "FAIL 403-forbidden: expected one API call, got $(wc -l < "$d/calls")"
  fails=1
else
  echo "OK 403-forbidden single call"
fi

# Retry a rate limit, then succeed.
d="$(new_case retry-then-pass)"
respond "$d" "$(runs_path ci.yml "$SHA")" "$(run_json completed success)"
printf 'gh: HTTP 429 Too Many Requests\n' >"$d/fail_stderr"
echo 2 >"$d/fail_left"
run_case retry-then-pass 0 "CI passed on ${SHA}" "passed=true"
if [ "$(wc -l < "$d/calls")" -lt 3 ]; then
  echo "FAIL retry-then-pass: expected fail, fail, success; got $(cat "$d/calls")"
  fails=1
else
  echo "OK retry-then-pass after two 429s"
fi

# ci_workflow input is used in the API path.
d="$(new_case custom-workflow)"
respond "$d" "$(runs_path ci-main.yml "$SHA")" "$(run_json completed success)"
set +e
env -i PATH="$TMP/bin:$PATH" HOME="$d" LANG=C.UTF-8 TMPDIR="$d" \
  FAKE_GH="$d" GH_TOKEN=fake REPOSITORY="$REPO" SHA="$SHA" \
  CI_WORKFLOW=ci-main.yml WAIT_SECONDS=2 SLEEP_SECONDS=0 \
  GITHUB_OUTPUT="$d/github_output" GITHUB_STEP_SUMMARY="$d/summary" \
  bash "$S" >"$d/log" 2>&1
got=$?
set -e
if [ "$got" -ne 0 ] || ! grep -qxF passed=true "$d/github_output"; then
  echo "FAIL custom-workflow"; sed 's/^/  | /' "$d/log"; fails=1
elif ! grep -q 'workflows/ci-main.yml/runs' "$d/calls"; then
  echo "FAIL custom-workflow: wrong path $(cat "$d/calls")"; fails=1
else
  echo "OK custom-workflow"
fi

# A missing gh fails at once, not after 85 minutes.
d="$(new_case missing-gh)"
mkdir -p "$d/bin"
ln -s "$(command -v bash)" "$d/bin/bash"
set +e
env -i PATH="$d/bin" HOME="$d" LANG=C.UTF-8 TMPDIR="$d" \
  REPOSITORY="$REPO" SHA="$SHA" WAIT_SECONDS=2 SLEEP_SECONDS=0 \
  GITHUB_OUTPUT="$d/github_output" GITHUB_STEP_SUMMARY="$d/summary" \
  bash "$S" >"$d/log" 2>&1
got=$?
set -e
if [ "$got" -eq 0 ] || ! grep -q "gh CLI is missing" "$d/log" "$d/summary"; then
  echo "FAIL missing-gh"; sed 's/^/  | /' "$d/log"; fails=1
else
  echo "OK missing-gh"
fi

if python3 -I - "${ROOT}/.github/workflows/db-deploy-gate.yml" "${ROOT}/scripts/db-deploy-gate-wait.sh" <<'PY'
import sys
wf, script = open(sys.argv[1], encoding="utf-8").read(), open(sys.argv[2], encoding="utf-8").read()
assert "timeout-minutes: 100" in wf
assert "WAIT_SECONDS:-5100" in script
assert "SLEEP_SECONDS:-30" in script
sys.exit(0)
PY
then echo "OK wait budget"; else echo "FAIL wait budget"; fails=1; fi

exit "${fails}"
