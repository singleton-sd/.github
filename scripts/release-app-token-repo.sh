#!/usr/bin/env bash
# Resolve the one repository actions/release-app-token scopes its token to
# (.github#164). The name comes from GITHUB_REPOSITORY, which the runner sets
# on every event: the event payload's repository name can be empty (for
# example on a schedule run), and an empty `repositories` would mint a token
# for every repository the App can reach. The `repositories` input is
# accepted only when it is empty or exactly that name; a list, an owner/name
# pair or another repository fails before any key is read.
# Inputs (env): GITHUB_REPOSITORY, REPOSITORIES_IN, GITHUB_OUTPUT.
# Writes name=<repository name> to GITHUB_OUTPUT.
set -euo pipefail

# Workflow-command data: encode %, CR and LF so a value cannot start a new
# command line.
encode() {
  local s="$1"
  s="${s//'%'/%25}"
  s="${s//$'\r'/%0D}"
  s="${s//$'\n'/%0A}"
  printf '%s' "$s"
}

fail() {
  echo "::error::$(encode "$1")" >&2
  exit 1
}

[ -n "${GITHUB_OUTPUT:-}" ] || fail "GITHUB_OUTPUT is not set."

full="${GITHUB_REPOSITORY:-}"
owner="${full%%/*}"
name="${full#*/}"
# Exactly owner/name, both non-empty, GitHub's name characters only.
if [ -z "$full" ] || [ "$name" = "$full" ] || [ -z "$owner" ] || [ -z "$name" ] ||
  [[ ! "$owner" =~ ^[A-Za-z0-9-]+$ ]] || [[ ! "$name" =~ ^[A-Za-z0-9._-]+$ ]] ||
  [ "$name" = . ] || [ "$name" = .. ]; then
  fail "Cannot read the repository name from GITHUB_REPOSITORY ('${full}'). The token is scoped to the caller's own repository only."
fi

requested="${REPOSITORIES_IN:-}"
if [ -n "$requested" ] && [ "$requested" != "$name" ]; then
  fail "repositories must be empty or exactly '${name}' (this repository), got '${requested}'. The singleton-release App token is scoped to the caller's own repository only (.github#164)."
fi

echo "Token repository: ${name}."
echo "name=${name}" >>"$GITHUB_OUTPUT"
