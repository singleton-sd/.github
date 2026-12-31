#!/usr/bin/env bash
# Publish a built marketing site to the root of the gh-pages branch and keep
# the preview folder (.github#126). pages-deploy-production.yml runs it; it
# needs git and the usual shell tools only.
#
# The preview folder input is checked before anything is cloned or pushed:
# an empty value would be an empty clean-exclude, which deletes every PR
# preview (.github#94), so it fails instead.
#
# Env:
#   PREVIEW_DIR     Preview folder at the gh-pages root that is kept as it is
#                   (required; one path segment such as pr-preview).
#   SITE_DIST       Directory with the built site (required; must hold
#                   index.html, no symlinks, no .git anywhere, no top-level
#                   PREVIEW_DIR).
#   REPO_URL        Git URL of the repository (required unless DRY_RUN).
#   GH_TOKEN        App token (optional). Sent only as an HTTP header for
#                   https://github.com/, never written to disk or a URL.
#   DRY_RUN         true: check the inputs and the site only; nothing is
#                   cloned or pushed.
#   SOURCE_BRANCH,  Optional pair (the workflow passes main and GITHUB_SHA).
#   SOURCE_SHA      Production is the branch tip: when the branch has moved
#                   past SOURCE_SHA (a newer commit merged while this one
#                   built, or a re-run of an old deploy), nothing is pushed,
#                   a notice says why and skipped=true goes to GITHUB_OUTPUT.
#                   An older commit never overwrites a newer site; the newer
#                   commit's own run deploys it.
#   PAGES_BRANCH    Default gh-pages.
#   CNAME and .github at the gh-pages root are kept unless the site has its own.
#   PUSH_ATTEMPTS   Default 3. A push rejected because the branch moved
#                   (a preview deploy landed first) is retried from a fresh
#                   clone, so the new preview is kept too.
# Usage: pages-publish-production.sh
set -euo pipefail

fail() {
  # Workflow command data: encode %, CR and LF so an input quoted in the
  # message cannot end it or start another command (.github#197).
  local msg="${1//'%'/%25}"
  msg="${msg//$'\r'/%0D}"
  msg="${msg//$'\n'/%0A}"
  echo "::error::${msg}" >&2
  exit 1
}

PREVIEW_DIR="${PREVIEW_DIR-}"
SITE_DIST="${SITE_DIST-}"
REPO_URL="${REPO_URL-}"
DRY_RUN="${DRY_RUN:-false}"
PAGES_BRANCH="${PAGES_BRANCH:-gh-pages}"
PUSH_ATTEMPTS="${PUSH_ATTEMPTS:-3}"

# 1. Inputs, before anything else (.github#94).
if [ -z "${PREVIEW_DIR//[[:space:]]/}" ]; then
  fail "The preview folder input (preview_umbrella) is empty. Refusing to deploy: production would delete every PR preview on ${PAGES_BRANCH} (.github#94). Pass the preview folder, for example pr-preview."
fi
if [[ ! "${PREVIEW_DIR}" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*$ ]]; then
  fail "The preview folder input (preview_umbrella) must be one folder name of letters, digits, '.', '_' and '-' that does not start with '.' or '-' (got '${PREVIEW_DIR}')."
fi
case "${DRY_RUN}" in
  true | false) ;;
  *) fail "DRY_RUN must be true or false (got '${DRY_RUN}')." ;;
esac
if [[ ! "${PUSH_ATTEMPTS}" =~ ^[1-9]$ ]]; then
  fail "PUSH_ATTEMPTS must be 1 to 9 (got '${PUSH_ATTEMPTS}')."
fi
if [[ ! "${PAGES_BRANCH}" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ ]]; then
  fail "PAGES_BRANCH '${PAGES_BRANCH}' is not a plain branch name."
fi

# 2. The built site.
[ -n "${SITE_DIST}" ] || fail "SITE_DIST is not set."
[ -d "${SITE_DIST}" ] || fail "The built site ${SITE_DIST} is not a directory. Did the build upload the artifact?"
[ -f "${SITE_DIST}/index.html" ] || fail "The built site has no index.html at its root."
# sed, not head: head stops reading after 5 lines, and with many more find then
# fails on the closed pipe and the message is lost (.github#495).
links="$(find "${SITE_DIST}" -type l -print | sed -n '1,5p')"
if [ -n "${links}" ]; then
  fail "The built site holds symlinks, which production deploys refuse: ${links//$'\n'/, }"
fi
# A .git entry anywhere (any case: macOS runners fold it) would replace the deploy clone's git config (hooks,
# gpg.program, ...) while the token is in the environment, or become a gitlink.
gits="$(find "${SITE_DIST}" -iname .git -print | sed -n '1,5p')"
if [ -n "${gits}" ]; then
  fail "The built site holds .git entries, which production deploys refuse: ${gits//$'\n'/, }"
fi
# .gitattributes could rewrite file bytes (eol, working-tree-encoding) on add.
attrs="$(find "${SITE_DIST}" -iname .gitattributes -print | sed -n '1,5p')"
if [ -n "${attrs}" ]; then
  fail "The built site holds .gitattributes files, which production deploys refuse: ${attrs//$'\n'/, }"
fi
if [ -e "${SITE_DIST}/${PREVIEW_DIR}" ]; then
  fail "The built site has its own top-level '${PREVIEW_DIR}', which would replace the PR previews. Rename it in the site or pass another preview folder."
fi
echo "OK preview folder '${PREVIEW_DIR}' is kept; the site has index.html, no symlinks and no .git."

if [ "${DRY_RUN}" = true ]; then
  echo "dry_run: nothing cloned or pushed."
  exit 0
fi
[ -n "${REPO_URL}" ] || fail "REPO_URL is not set."

# 3. Sync and push.
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
# Every git call runs with no user config (any git version: HOME and
# XDG_CONFIG_HOME point at an empty directory) and no templates, so config
# planted in ~/.gitconfig or an init.templateDir by an earlier job on a
# shared runner never reaches the deploy repo.
mkdir -p "${work}/home"
export GIT_CONFIG_GLOBAL=/dev/null HOME="${work}/home" XDG_CONFIG_HOME="${work}/home" GIT_TEMPLATE_DIR=
# Hooks, fsmonitor, signing, attribute files (filter drivers), askpass and
# credential helpers are forced off on every call too, and the network calls,
# which carry the auth header, run outside any repository (with_auth). A
# runner's proxy or CA bundle belongs in /etc/gitconfig or the proxy
# environment variables.
git_safe() {
  git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.excludesFile=/dev/null \
    -c commit.gpgSign=false -c credential.helper= -c core.attributesFile=/dev/null \
    -c core.askPass= "$@"
}
encoded=""
if [ -n "${GH_TOKEN:-}" ]; then
  encoded="$(printf '%s' "x-access-token:${GH_TOKEN}" | base64 | tr -d '\n')"
  if [ -n "${GITHUB_ACTIONS:-}" ]; then
    echo "::add-mask::${encoded}"
  fi
fi
# Only the encoded header is needed from here on: git children do not get
# GH_TOKEN in their environment (this process's initial environ still has it).
unset GH_TOKEN GIT_ASKPASS SSH_ASKPASS
export GIT_TERMINAL_PROMPT=0
SOURCE_BRANCH="${SOURCE_BRANCH-}"
SOURCE_SHA="${SOURCE_SHA-}"
if [ -n "${SOURCE_BRANCH}${SOURCE_SHA}" ] && { [ -z "${SOURCE_BRANCH}" ] || [ -z "${SOURCE_SHA}" ]; }; then
  fail "Set both SOURCE_BRANCH and SOURCE_SHA, or neither."
fi
if [ -n "${SOURCE_SHA}" ]; then
  [[ "${SOURCE_SHA}" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || fail "SOURCE_SHA must be a full lowercase commit SHA (got '${SOURCE_SHA}')."
  [[ "${SOURCE_BRANCH}" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ ]] || fail "SOURCE_BRANCH '${SOURCE_BRANCH}' is not a plain branch name."
fi
# Network git calls get the auth header through the environment of a
# subshell, never on a command line (/proc/<pid>/cmdline is world-readable).
with_auth() {
  (
    # No repository around the current directory (a workspace .git/config
    # left by caller code).
    export GIT_CEILING_DIRECTORIES="${work}"
    cd "${work}"
    if [ -n "${encoded}" ]; then
      # Appended after any GIT_CONFIG_* entries the runner already exports.
      local n="${GIT_CONFIG_COUNT:-0}"
      [[ "${n}" =~ ^[0-9]+$ ]] || n=0
      export "GIT_CONFIG_KEY_${n}=http.https://github.com/.extraheader"
      export "GIT_CONFIG_VALUE_${n}=AUTHORIZATION: basic ${encoded}"
      export GIT_CONFIG_COUNT=$((n + 1))
    fi
    "$@"
  )
}


publish_once() {
  local site="${work}/site"
  rm -rf "${site}"
  # ls-remote patterns match ref suffixes (feature/gh-pages matches
  # gh-pages), so compare the full ref name; a failed lookup is an error, not
  # a missing branch.
  local refs
  if ! refs="$(with_auth git_safe ls-remote --heads -- "${REPO_URL}")"; then
    echo "::warning::Could not list the branches of ${REPO_URL}." >&2
    return 1
  fi
  if [ -n "${SOURCE_SHA}" ]; then
    local tip
    tip="$(awk -v want="refs/heads/${SOURCE_BRANCH}" '$2 == want { print $1 }' <<<"${refs}")"
    if [ "${tip}" != "${SOURCE_SHA}" ]; then
      echo "::notice::${SOURCE_BRANCH} is at ${tip:-nothing}, not this run's ${SOURCE_SHA}. Nothing pushed, so an older commit never replaces a newer site; the run for ${SOURCE_BRANCH}'s tip deploys it. If that commit started no deploy, dispatch the workflow on ${SOURCE_BRANCH}."
      if [ -n "${GITHUB_OUTPUT:-}" ]; then
        echo "skipped=true" >>"${GITHUB_OUTPUT}"
      fi
      return 0
    fi
  fi
  if awk -v want="refs/heads/${PAGES_BRANCH}" '$2 == want { found = 1 } END { exit !found }' <<<"${refs}"; then
    with_auth git_safe clone --quiet --template= --depth 1 --branch "${PAGES_BRANCH}" --single-branch -- "${REPO_URL}" "${site}"
  else
    echo "${PAGES_BRANCH} does not exist yet; creating it."
    git_safe init --quiet --template= "${site}"
    git_safe -C "${site}" checkout --quiet --orphan "${PAGES_BRANCH}"
    git_safe -C "${site}" remote add origin -- "${REPO_URL}"
  fi

  local before
  before="$(git_safe -C "${site}" ls-tree -d HEAD -- "${PREVIEW_DIR}" 2>/dev/null || true)"

  # Kept unless the site ships its own: the preview folder, and CNAME and
  # .github, which GitHub Pages settings or the repo may have put there (the
  # custom domain lives in CNAME).
  local keep=(! -name .git ! -name "${PREVIEW_DIR}")
  local name
  for name in CNAME .github; do
    if [ ! -e "${SITE_DIST}/${name}" ]; then
      keep+=(! -name "${name}")
    fi
  done
  find "${site}" -mindepth 1 -maxdepth 1 "${keep[@]}" -exec rm -rf {} +
  cp -R -- "${SITE_DIST}/." "${site}/"
  touch "${site}/.nojekyll"
  # -f: a .gitignore in the site (or the runner's excludes) must not leave
  # built files out after the old copies were deleted.
  git_safe -C "${site}" add -A -f

  # The preview folder must be exactly what it was.
  if ! git_safe -C "${site}" diff --cached --quiet -- "${PREVIEW_DIR}"; then
    fail "Internal check: the deploy would change ${PREVIEW_DIR}/. Nothing was pushed."
  fi
  if [ -n "${before}" ]; then
    echo "Kept ${PREVIEW_DIR}/ ($(git_safe -C "${site}" ls-tree -r --name-only HEAD -- "${PREVIEW_DIR}" | wc -l | tr -d ' ') files)."
  fi

  if git_safe -C "${site}" rev-parse --verify --quiet HEAD >/dev/null &&
    git_safe -C "${site}" diff --cached --quiet; then
    echo "${PAGES_BRANCH} already holds this site; nothing to push."
    return 0
  fi
  git_safe -C "${site}" -c user.name="singleton-release[bot]" \
    -c user.email="singleton-release[bot]@users.noreply.github.com" \
    commit --quiet -m "chore(pages): deploy ${SOURCE_SHA:-${GITHUB_SHA:-site}}"
  with_auth git_safe -C "${site}" push --quiet origin "HEAD:refs/heads/${PAGES_BRANCH}"
  echo "Pushed $(git_safe -C "${site}" rev-parse HEAD) to ${PAGES_BRANCH}."
}

attempt=1
while :; do
  # Not in an if: errexit is off inside a condition, so a failed push would
  # look like success.
  set +e
  (
    set -e
    publish_once
  )
  rc=$?
  set -e
  if [ "${rc}" -eq 0 ]; then
    exit 0
  fi
  if [ "${attempt}" -ge "${PUSH_ATTEMPTS}" ]; then
    fail "Deploy failed after ${attempt} attempts."
  fi
  echo "::warning::Push attempt ${attempt} failed (the branch may have moved); retrying from a fresh clone." >&2
  attempt=$((attempt + 1))
  sleep "${PUSH_RETRY_SLEEP:-5}"
done
