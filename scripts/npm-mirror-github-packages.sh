#!/usr/bin/env bash
# Mirror npmjs releases to GitHub Packages byte for byte (.github#281; Pato,
# 27 Dec 2026: "public to both if possible"). Step script of
# npm-mirror-github-packages.yml, after setup-node's GitHub Packages .npmrc.
# No checkout, no install, no package scripts: the file npmjs serves is the
# file published.
#
# Env: PACKAGES (npm names, separated by spaces, commas or newlines),
# VERSION (X.Y.Z, or empty for each package's npmjs latest), DRY_RUN
# ('true': download and check from npmjs only; GitHub Packages is not
# contacted, so a caller whose token can't read the package can test it, and
# npm 11's dry run, which refuses a published version, never runs),
# GITHUB_OUTPUT.
#
# Per package:
# 1. npm pack NAME@VERSION from npmjs; its sha512 must equal npmjs's
#    dist.integrity. lib-publish-verify.mjs then checks the tarball (an
#    @singleton-sd/ name, this version, plain entries, publishConfig only
#    pointing at GitHub Packages or provenance).
# 2. Already on GitHub Packages with the same integrity: skip. With other
#    contents: fail.
# 3. Older than GitHub Packages' latest: --tag backport (.github#188).
# 4. npm publish --provenance=false (no id-token here, and GitHub Packages
#    takes none; npm 11 lets the flag win over a packed publishConfig).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GH_REGISTRY=https://npm.pkg.github.com
NPMJS_REGISTRY=https://registry.npmjs.org/
SEMVER='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'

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

: "${GITHUB_OUTPUT:?}"
VERSION="${VERSION:-}"
DRY_RUN="${DRY_RUN:-false}"
[ -z "${VERSION}" ] || [[ "${VERSION}" =~ ${SEMVER} ]] || fail "version must be X.Y.Z or empty (got '${VERSION}')."
read -r -a names <<<"${PACKAGES//[,$'\n']/ }"
[ "${#names[@]}" -gt 0 ] || fail "packages is empty."

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

# view REGISTRY ARGS...: npm view against one registry, for the package's
# scope too (setup-node maps @singleton-sd to GitHub Packages, which would win
# over --registry). Prints the value; exit 3 on E404; any other npm failure
# fails with npm's error, encoded.
view() {
  local registry="$1" scope="${2%%/*}" out
  shift
  if out="$(npm view "$@" --registry "${registry}" "--${scope}:registry=${registry}" --prefer-online 2>"${work}/err")"; then
    printf '%s' "${out}"
    return 0
  fi
  if grep -q E404 "${work}/err"; then return 3; fi
  fail "npm view $* on ${registry} failed. Its error output: $(cat "${work}/err")"
}

published=()
for name in "${names[@]}"; do
  [[ "${name}" == @singleton-sd/* ]] || fail "${name} is not an @singleton-sd/ package."
  scope="${name%%/*}"
  version="${VERSION}"
  if [ -z "${version}" ]; then
    version="$(view "${NPMJS_REGISTRY}" "${name}" dist-tags.latest)" || fail "${name} is not on npmjs.com."
    [[ "${version}" =~ ${SEMVER} ]] || fail "npmjs latest for ${name} is '${version}', not X.Y.Z. Pass version."
  fi
  spec="${name}@${version}"
  expected="$(view "${NPMJS_REGISTRY}" "${spec}" dist.integrity)" || fail "${spec} is not on npmjs.com."
  [ -n "${expected}" ] || fail "${spec} is not on npmjs.com."

  dir="${work}/${name//\//-}"
  mkdir -p "${dir}"
  tarball="$(cd "${dir}" && npm pack "${spec}" --registry "${NPMJS_REGISTRY}" "--${scope}:registry=${NPMJS_REGISTRY}" --silent)" \
    || fail "npm pack ${spec} from npmjs.com failed."
  tarball="${dir}/${tarball}"
  actual="sha512-$(openssl dgst -sha512 -binary "${tarball}" | base64 -w0)"
  [ "${actual}" = "${expected}" ] || fail "${spec}: downloaded tarball has integrity ${actual}, npmjs records ${expected}."
  EXPECTED_NAMES="${name}" VERSION="${version}" node "${here}/lib-publish-verify.mjs" "${dir}" >/dev/null \
    || fail "${spec} failed the GitHub Packages checks (see the error above)."

  if [ "${DRY_RUN}" = true ]; then
    echo "dry run: ${spec} downloaded from npmjs.com and checked (${expected}); GitHub Packages not contacted."
    continue
  fi
  tag_args=()
  rc=0
  existing="$(view "${GH_REGISTRY}" "${spec}" dist.integrity)" || rc=$?
  if [ "${rc}" -ne 0 ] && [ "${rc}" -ne 3 ]; then exit "${rc}"; fi
  if [ -n "${existing}" ]; then
    [ "${existing}" = "${expected}" ] \
      || fail "${spec} is already on GitHub Packages with other contents (${existing}; npmjs has ${expected})."
    echo "${spec} is already on GitHub Packages with these contents; skipped."
    continue
  fi
  rc=0
  latest="$(view "${GH_REGISTRY}" "${name}" dist-tags.latest)" || rc=$?
  if [ "${rc}" -ne 0 ] && [ "${rc}" -ne 3 ]; then exit "${rc}"; fi
  tag_rc=0
  tag="$(bash "${here}/npm-backport-tag.sh" "${version}" "${latest}")" || tag_rc=$?
  if [ "${tag_rc}" -eq 2 ] && [ "${tag}" = latest-not-semver ]; then
    echo "::warning::GitHub Packages latest for ${name} is '$(encode "${latest}")', not X.Y.Z; ${version} becomes latest."
  elif [ "${tag_rc}" -ne 0 ]; then
    fail "npm-backport-tag.sh failed (exit ${tag_rc}) for ${spec}."
  elif [ "${tag}" = backport ]; then
    echo "::notice::GitHub Packages latest for ${name} is ${latest}; ${version} goes out under the backport dist-tag."
    tag_args=(--tag backport)
  elif [ -n "${tag}" ]; then
    fail "npm-backport-tag.sh printed an unexpected decision for ${spec}."
  fi
  # GitHub Packages has no Trusted Publishing; GITHUB_TOKEN is the only option (D-ST-3).
  npm publish "${tarball}" --ignore-scripts --provenance=false \
    --registry "${GH_REGISTRY}" "--${scope}:registry=${GH_REGISTRY}" "${tag_args[@]}"
  published+=("${spec}")
done
echo "published=${published[*]}" >> "${GITHUB_OUTPUT}"
