#!/usr/bin/env bash
# Publish step of assets-publish-github-packages.yml (.github#270). Runs in
# the github-packages job, after `assets-publish.mjs verify`, with setup-node's
# GitHub Packages .npmrc (NODE_AUTH_TOKEN) in place.
#
# Env: NAME, VERSION (from the build job), ARTIFACT_DIR (the downloaded
# artifact, one .tgz in it), REPO_PRIVATE (github.event.repository.private as
# text: 'true', 'false' or empty), NPM_PUBLISH (the caller's npm_publish,
# default true), GITHUB_OUTPUT. NPMJS_ATTEMPTS / NPMJS_DELAY (7 x 60 s) are for tests.
#
# 1. lib-publish-verify.mjs checks the tarball: an @singleton-sd/ name, this
#    version, plain package/ entries, no .git, and no publishConfig that could send it
#    anywhere but GitHub Packages. publishConfig.provenance is refused too.
# 2. Public repo: the tarball must be byte for byte the one on npmjs.com, so
#    both registries serve the same package. Still not on npmjs after about
#    6 minutes (npmjs's CDN caches for 5) fails; only npm_publish: false makes
#    a missing version a notice.
# 3. Already on GitHub Packages with the same integrity: nothing to do
#    (a re-run). With other contents: fail; release a new version.
# 4. A version older than GitHub Packages' latest goes out under the backport
#    dist-tag, as on npmjs (.github#188), so latest never moves back.
# 5. npm publish runs with workflow commands stopped: its warnings quote the
#    caller's manifest values, which may hold `##[` (.github#395).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GH_REGISTRY=https://npm.pkg.github.com
NPMJS_REGISTRY=https://registry.npmjs.org/

# Encode %, CR and LF for the workflow command (.github#197).
encode() {
  local s="${1//'%'/%25}"
  s="${s//$'\r'/%0D}"
  printf '%s' "${s//$'\n'/%0A}"
}
fail() {
  echo "::error::$(encode "$*")" >&2
  exit 1
}
# After npm publish: on stdout, the stream that carries the wrapper's resume
# line, so the runner reads the error after it. On stderr it could be read
# while commands are still stopped, and lose its annotation (.github#395).
fail_out() {
  echo "::error::$(encode "$*")"
  exit 1
}

: "${NAME:?}" "${VERSION:?}" "${ARTIFACT_DIR:?}" "${GITHUB_OUTPUT:?}"
NPM_PUBLISH="${NPM_PUBLISH:-true}"
NPMJS_ATTEMPTS="${NPMJS_ATTEMPTS:-7}"
NPMJS_DELAY="${NPMJS_DELAY:-60}"
spec="${NAME}@${VERSION}"
scope="${NAME%%/*}"
err="$(mktemp)"
# The npm publish marker (.github#334): no file until npm has run, and gone
# on any exit, a failed publish included.
ran="$(mktemp)"
rm -f "${ran}"
trap 'rm -f "${err}" "${ran}"' EXIT

checked="$(EXPECTED_NAMES="${NAME}" VERSION="${VERSION}" node "${here}/lib-publish-verify.mjs" "${ARTIFACT_DIR}")" \
  || fail "The tarball for ${spec} failed the GitHub Packages checks (see the error above)."
[ "$(printf '%s\n' "${checked}" | wc -l)" -eq 1 ] || fail "Expected one tarball in the artifact."
IFS=$'\t' read -r tarball checked_spec integrity <<<"${checked}"
[ "${checked_spec}" = "${spec}" ] || fail "The tarball holds ${checked_spec}, not ${spec}."
# GitHub Packages takes no provenance and this job has no id-token, so a
# packed publishConfig.provenance would only make npm publish fail later.
# assets-publish.yml passes --provenance to npmjs itself.
tar -xOzf "${tarball}" package/package.json \
  | node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>process.exit(JSON.parse(s).publishConfig?.provenance ? 3 : 0))' \
  || fail "${spec}: remove publishConfig.provenance from package.json. GitHub Packages does not take provenance; assets-publish.yml passes --provenance to npmjs on its own."

# view REGISTRY WHAT...: npm view against one registry for this package's
# scope too (setup-node maps the scope to GitHub Packages, which would win
# over --registry). Prints the value; exit 3 for E404 (no such package);
# any other npm failure fails the step with npm's error, encoded.
view() {
  local registry="$1"; shift
  local out
  if out="$(npm view "$@" --registry "${registry}" "--${scope}:registry=${registry}" --prefer-online 2>"${err}")"; then
    printf '%s' "${out}"
    return 0
  fi
  if grep -q E404 "${err}"; then return 3; fi
  fail "npm view $* on ${registry} failed. Its error output: $(cat "${err}")"
}

if [ "${REPO_PRIVATE}" = false ]; then
  # npmjs's CDN caches package data for up to 5 minutes, so a version just
  # published can look missing: retry for a bit over that before failing.
  # Only an explicit npm_publish: false means "not on npmjs by design".
  npmjs=""
  for attempt in $(seq 1 "${NPMJS_ATTEMPTS}"); do
    rc=0
    npmjs="$(view "${NPMJS_REGISTRY}" "${spec}" dist.integrity)" || rc=$?
    if [ "${rc}" -ne 0 ] && [ "${rc}" -ne 3 ]; then exit "${rc}"; fi
    if [ -n "${npmjs}" ] || [ "${NPM_PUBLISH}" = false ]; then break; fi
    [ "${attempt}" -eq "${NPMJS_ATTEMPTS}" ] || { echo "${spec} is not on npmjs.com yet (attempt ${attempt}/${NPMJS_ATTEMPTS}); waiting ${NPMJS_DELAY}s."; sleep "${NPMJS_DELAY}"; }
  done
  if [ -z "${npmjs}" ] && [ "${NPM_PUBLISH}" = false ]; then
    echo "::notice::${spec} is not on npmjs.com and npm_publish is false; nothing to compare. GitHub Packages gets this build."
  elif [ -z "${npmjs}" ]; then
    fail "${spec} is not on npmjs.com yet, so this build can't be compared with it. Re-run failed jobs once the npm job has published it (or pass npm_publish: false if this repo doesn't publish to npmjs)."
  elif [ "${npmjs}" != "${integrity}" ]; then
    fail "${spec} on npmjs.com has integrity ${npmjs}, this build packed ${integrity}. The two registries would serve different contents: make the build reproducible, then release a new version."
  else
    echo "${spec} matches npmjs.com (${integrity})."
  fi
fi

rc=0
existing="$(view "${GH_REGISTRY}" "${spec}" dist.integrity)" || rc=$?
if [ "${rc}" -ne 0 ] && [ "${rc}" -ne 3 ]; then exit "${rc}"; fi
if [ -n "${existing}" ]; then
  [ "${existing}" = "${integrity}" ] \
    || fail "${spec} is already on GitHub Packages with other contents (${existing}, this run packed ${integrity}). Release a new version."
  echo "${spec} is already on GitHub Packages with these contents; nothing to do."
  echo "published=false" >> "${GITHUB_OUTPUT}"
  exit 0
fi

rc=0
latest="$(view "${GH_REGISTRY}" "${NAME}" dist-tags.latest)" || rc=$?
if [ "${rc}" -ne 0 ] && [ "${rc}" -ne 3 ]; then exit "${rc}"; fi
tag_rc=0
tag="$(bash "${here}/npm-backport-tag.sh" "${VERSION}" "${latest}")" || tag_rc=$?
tag_args=()
if [ "${tag_rc}" -eq 2 ] && [ "${tag}" = latest-not-semver ]; then
  echo "::warning::GitHub Packages latest for ${NAME} is '$(encode "${latest}")', not X.Y.Z; publishing ${VERSION} with no backport tag, so it becomes latest."
elif [ "${tag_rc}" -ne 0 ]; then
  fail "npm-backport-tag.sh failed (exit ${tag_rc}) for ${VERSION} against GitHub Packages latest."
elif [ "${tag}" = backport ]; then
  echo "::notice::GitHub Packages latest is ${latest}; publishing ${VERSION} under the backport dist-tag."
  tag_args=(--tag backport)
elif [ -n "${tag}" ]; then
  fail "npm-backport-tag.sh printed an unexpected decision for ${VERSION}."
fi

# GitHub Packages has no Trusted Publishing; GITHUB_TOKEN (packages: write)
# is the only option (D-ST-3), and there is no provenance.
# setup-node's problem matchers read every line, even while commands are
# stopped: a tsc- or eslint-shaped npm warning quoting a caller's bin would
# still make an annotation. No TypeScript or ESLint runs here (.github#395).
echo "::remove-matcher owner=tsc::"
echo "::remove-matcher owner=eslint-stylish::"
echo "::remove-matcher owner=eslint-compact::"
COMMANDS_STOPPED_RAN="${ran}" node "${here}/commands-stopped.mjs" \
  npm publish "${tarball}" --ignore-scripts --registry "${GH_REGISTRY}" "--${scope}:registry=${GH_REGISTRY}" "${tag_args[@]}" \
  || fail_out "npm publish failed for ${spec}; its output above is shown without workflow commands."
# Exit 0 with no marker: the wrapper didn't run npm (.github#334).
[ -f "${ran}" ] || fail_out "npm publish did not run for ${spec}; refusing to report it published."
echo "published=true" >> "${GITHUB_OUTPUT}"
