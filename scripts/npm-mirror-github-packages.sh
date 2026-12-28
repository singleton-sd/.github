#!/usr/bin/env bash
# Mirror npmjs releases to GitHub Packages byte for byte (.github#281). Step
# script of npm-mirror-github-packages.yml; docs/npm-mirror.md says what it
# does. Env: PACKAGES, VERSION, DRY_RUN, GITHUB_OUTPUT; NPMJS_ATTEMPTS and
# NPMJS_DELAY (7 x 60 s, npmjs's CDN caches package data for 5 minutes).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GH_REGISTRY=https://npm.pkg.github.com
NPMJS_REGISTRY=https://registry.npmjs.org/
SEMVER='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
NAME_RE='^@singleton-sd/[a-z0-9][a-z0-9._-]*$' # as lib-publish-verify.mjs
INTEGRITY_RE='^sha512-[A-Za-z0-9+/]+=*$'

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
NPMJS_ATTEMPTS="${NPMJS_ATTEMPTS:-7}"
NPMJS_DELAY="${NPMJS_DELAY:-60}"
[ -z "${VERSION}" ] || [[ "${VERSION}" =~ ${SEMVER} ]] || fail "version must be X.Y.Z or empty (got '${VERSION}')."
read -r -a names <<<"${PACKAGES//[,$'\n']/ }"
[ "${#names[@]}" -gt 0 ] || fail "packages is empty."
# Names only, before any npm call: a spec such as name@file:dir would make
# npm read (and run) something that isn't on npmjs.
for name in "${names[@]}"; do
  [[ "${name}" =~ ${NAME_RE} ]] || fail "'${name}' is not an @singleton-sd/ package name."
done

work="$(mktemp -d)"
# A cache of our own: self-hosted runners keep ~/.npm between jobs, and a
# poisoned cache could serve both the integrity and the tarball it checks.
export npm_config_cache="${work}/npm-cache"
published=()
# Written on every exit, so a later package's failure keeps what went out.
trap 'echo "published=${published[*]}" >> "${GITHUB_OUTPUT}"; rm -rf "${work}"' EXIT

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

for name in "${names[@]}"; do
  scope="${name%%/*}"
  version="${VERSION}"
  if [ -z "${version}" ]; then
    # Backfill only: right after a release, npmjs's cached latest can still
    # be the previous version, so callers pass the version they published.
    rc=0
    version="$(view "${NPMJS_REGISTRY}" "${name}" dist-tags.latest)" || rc=$?
    if [ "${rc}" -eq 3 ]; then fail "${name} is not on npmjs.com."; elif [ "${rc}" -ne 0 ]; then exit "${rc}"; fi
    [[ "${version}" =~ ${SEMVER} ]] || fail "npmjs latest for ${name} is '${version}', not X.Y.Z. Pre-releases are not mirrored."
  fi
  spec="${name}@${version}"
  # Missing (E404 or empty) can be npmjs's CDN cache: wait, then fail.
  expected=""
  for attempt in $(seq 1 "${NPMJS_ATTEMPTS}"); do
    rc=0
    expected="$(view "${NPMJS_REGISTRY}" "${spec}" dist.integrity)" || rc=$?
    if [ "${rc}" -ne 0 ] && [ "${rc}" -ne 3 ]; then exit "${rc}"; fi
    [ -z "${expected}" ] || break
    if [ "${attempt}" -lt "${NPMJS_ATTEMPTS}" ]; then
      echo "${spec} is not on npmjs.com yet (attempt ${attempt}/${NPMJS_ATTEMPTS}); waiting ${NPMJS_DELAY}s."
      sleep "${NPMJS_DELAY}"
    fi
  done
  [ -n "${expected}" ] || fail "${spec} is not on npmjs.com after ${NPMJS_ATTEMPTS} attempts. Re-run failed jobs once it is."
  [[ "${expected}" =~ ${INTEGRITY_RE} ]] || fail "npmjs records integrity '${expected}' for ${spec}, not sha512."

  dir="${work}/${name//\//-}"
  mkdir -p "${dir}"
  tarball="$(cd "${dir}" && npm pack "${spec}" --ignore-scripts --registry "${NPMJS_REGISTRY}" "--${scope}:registry=${NPMJS_REGISTRY}" --silent)" \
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
  echo "published ${spec}"
done
