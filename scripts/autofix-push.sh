#!/usr/bin/env bash
# Push autofix's commit to the PR branch (.github#145). Run from the caller
# checkout. The token never goes on a command line: the shared self-hosted
# runners (singleton-home-1) let other processes read /proc/<pid>/cmdline,
# and ::add-mask:: hides values from logs only (#131). The auth header is
# written by the shell builtin to a 0600 git config file under RUNNER_TEMP,
# included through GIT_CONFIG_COUNT/GIT_CONFIG_KEY_n=include.path (appended
# after any entries already set), and removed on exit. Works for any token
# (GITHUB_TOKEN or an App token, .github#154).
# No force: if the branch moved since the fix ran, the push is rejected and
# the new head gets its own autofix run.
# Inputs (env): TOKEN, HEAD_REF, GITHUB_OUTPUT, RUNNER_TEMP;
#   GITHUB_SERVER_URL (default https://github.com).
# Outputs: pushed=true|false, sha=<pushed commit> when pushed.
set -euo pipefail

encode() {
  local s="${1//'%'/%25}"
  s="${s//$'\r'/%0D}"
  s="${s//$'\n'/%0A}"
  printf '%s' "$s"
}

fail() {
  echo "::error::$(encode "$1")" >&2
  exit 1
}

[ -n "${GITHUB_OUTPUT:-}" ] || fail "GITHUB_OUTPUT is not set."
[ -n "${RUNNER_TEMP:-}" ] && [ -d "${RUNNER_TEMP}" ] || fail "RUNNER_TEMP is not set or not a directory."
[ -n "${TOKEN:-}" ] || fail "TOKEN is empty: no token to push with."
head_ref="${HEAD_REF:-}"
git check-ref-format --branch "$head_ref" >/dev/null 2>&1 ||
  fail "HEAD_REF is not a valid branch name: '${head_ref}'."

host="${GITHUB_SERVER_URL:-https://github.com}"
host="${host%/}"

auth="$(printf 'x-access-token:%s' "${TOKEN}" | base64 -w0)"
echo "::add-mask::${auth}"

umask 077
authcfg="$(mktemp "${RUNNER_TEMP}/autofix-push-auth.XXXXXX")"
pusherr="$(mktemp "${RUNNER_TEMP}/autofix-push-err.XXXXXX")"
trap 'rm -f "$authcfg" "$pusherr"' EXIT
# Not guaranteed on a cancel: the runner may SIGKILL this process before the
# trap runs. The file then stays until the runner's job-end or next-job temp
# cleanup. GITHUB_TOKEN expires when the job ends; an App token that its
# action could not revoke lives up to 1 hour.
chmod 600 "$authcfg"
# Written by the shell builtin, so the header is on no command line.
printf '[http "%s/"]\n\textraheader = AUTHORIZATION: basic %s\n' "$host" "$auth" >"$authcfg"
unset auth TOKEN

n="${GIT_CONFIG_COUNT:-0}"
[[ "$n" =~ ^[0-9]+$ ]] || n=0
export "GIT_CONFIG_KEY_${n}=include.path" "GIT_CONFIG_VALUE_${n}=${authcfg}"
export GIT_CONFIG_COUNT=$((n + 1))

if git push origin "HEAD:refs/heads/${head_ref}" 2>"$pusherr"; then
  sha="$(git rev-parse HEAD)"
  { echo "pushed=true"; echo "sha=${sha}"; } >>"$GITHUB_OUTPUT"
  echo "Pushed ${sha} to ${head_ref}"
elif grep -qE '\[rejected\].*(non-fast-forward|fetch first)' "$pusherr" &&
  ! grep -q 'remote rejected' "$pusherr"; then
  cat "$pusherr"
  echo "::notice::${head_ref} moved while autofix ran; nothing pushed. The new head gets its own run."
  echo "pushed=false" >>"$GITHUB_OUTPUT"
else
  cat "$pusherr"
  fail "push to ${head_ref} failed."
fi
