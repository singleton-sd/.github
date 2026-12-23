# shellcheck shell=bash
# Source this from a bash `run:` step to give every later git call in that
# step the App token's auth header (.github#177). Same approach as
# autofix-push.sh (.github#145): the token never goes on a command line (the
# shared self-hosted runners, singleton-home-1, let other processes read
# /proc/<pid>/cmdline, and ::add-mask:: hides values from logs only, #131),
# and never into the checkout's .git/config. The header is written by the
# shell builtin to a 0600 git config file under RUNNER_TEMP, included through
# GIT_CONFIG_COUNT/GIT_CONFIG_KEY_n=include.path (appended after any entries
# already set, which stay), and removed when the step's shell exits.
#
# Usage, in a step with `env: GIT_AUTH_TOKEN: <token>`:
#   . .github-workflows-src/scripts/git-auth-include.sh
#   git push ...            # or a script that runs git and keeps the env
# Inputs (env): GIT_AUTH_TOKEN (unset once read), RUNNER_TEMP;
#   GITHUB_SERVER_URL (default https://github.com).
# Sets an EXIT trap in the sourcing shell; do not set another one after it.

git_auth_include_fail() {
  local s="${1//'%'/%25}"
  s="${s//$'\r'/%0D}"
  s="${s//$'\n'/%0A}"
  echo "::error::${s}" >&2
  exit 1
}

[ -n "${RUNNER_TEMP:-}" ] && [ -d "${RUNNER_TEMP}" ] ||
  git_auth_include_fail "RUNNER_TEMP is not set or not a directory."
[ -n "${GIT_AUTH_TOKEN:-}" ] || git_auth_include_fail "GIT_AUTH_TOKEN is empty: no token for git."

git_auth_host="${GITHUB_SERVER_URL:-https://github.com}"
git_auth_host="${git_auth_host%/}"

git_auth_value="$(printf 'x-access-token:%s' "${GIT_AUTH_TOKEN}" | base64 -w0)"
echo "::add-mask::${git_auth_value}"

git_auth_umask="$(umask)"
umask 077
git_auth_cfg="$(mktemp "${RUNNER_TEMP}/git-auth.XXXXXX")"
umask "${git_auth_umask}"
trap 'rm -f "${git_auth_cfg}"' EXIT
# Not guaranteed on a cancel: the runner may SIGKILL the step before the trap
# runs. The file then stays until the runner's job-end or next-job temp
# cleanup. The token is revoked by the token action's post step; if that does
# not run either, it stays valid for up to one hour.
chmod 600 "${git_auth_cfg}"
# Written by the shell builtin, so the header is on no command line. The empty
# value first drops any host-level header (http.extraheader or
# http.<host>/.extraheader) a stale .git/config still holds, so git sends
# exactly one. A stale entry for a more specific URL (a repo path) is not
# reset; nothing in these workflows writes one.
printf '[http "%s/"]\n\textraheader =\n\textraheader = AUTHORIZATION: basic %s\n' \
  "${git_auth_host}" "${git_auth_value}" >"${git_auth_cfg}"
unset git_auth_value GIT_AUTH_TOKEN

git_auth_n="${GIT_CONFIG_COUNT:-0}"
# A bad count would make the include overwrite entries already set: refuse it.
[[ "${git_auth_n}" =~ ^[0-9]+$ ]] || git_auth_include_fail "GIT_CONFIG_COUNT is not a number: '${git_auth_n}'."
git_auth_n=$((10#${git_auth_n}))
export "GIT_CONFIG_KEY_${git_auth_n}=include.path" "GIT_CONFIG_VALUE_${git_auth_n}=${git_auth_cfg}"
export GIT_CONFIG_COUNT=$((git_auth_n + 1))
unset git_auth_n git_auth_umask git_auth_host
