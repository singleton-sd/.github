#!/usr/bin/env bash
# Tests for scripts/npm-mirror-github-packages.sh (.github#281) with a stub npm.
# check() evals its condition later, so the conditions are single-quoted on purpose.
# shellcheck disable=SC2016
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="${here}/npm-mirror-github-packages.sh"
T="$(mktemp -d)"
trap 'rm -rf "${T}"' EXIT
pass=0

mkdir -p "${T}/bin"
# Stub npm. NPMJS_LATEST, NPMJS_INTEGRITY, GH_VIEW, GH_LATEST: a value, ''
# (exists, no such version), E404 or ERR. pack copies ${TGZ}. Calls are logged.
cat > "${T}/bin/npm" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${NPM_LOG}"
printf '%s\n' "${npm_config_cache:-}" >> "${NPM_LOG}.cache"
registry=""
for a in "$@"; do case "${a}" in https://*) [ -n "${registry}" ] || registry="${a}" ;; esac; done
answer() {
  case "$1" in
    E404) echo "npm error code E404" >&2; exit 1 ;;
    ERR) echo "npm error code ETIMEDOUT" >&2; exit 1 ;;
    *) printf '%s\n' "$1" ;;
  esac
}
case "$1" in
  view)
    if [ "${registry}" = https://registry.npmjs.org/ ]; then
      if [ "$3" = dist-tags.latest ]; then answer "${NPMJS_LATEST}"; exit 0; fi
      # NPMJS_MISS=N: the first N integrity lookups miss (npmjs's CDN cache).
      n=$(( $(cat "${NPM_LOG}.miss" 2>/dev/null || echo 0) + 1 )); echo "${n}" > "${NPM_LOG}.miss"
      if [ "${n}" -le "${NPMJS_MISS:-0}" ]; then answer E404; fi
      answer "${NPMJS_INTEGRITY}"
    elif [ "$3" = dist-tags.latest ]; then answer "${GH_LATEST}"
    else answer "${GH_VIEW}"; fi ;;
  pack) cp "${TGZ}" "./$(basename "${TGZ}")"; basename "${TGZ}" ;;
  publish) exit 0 ;;
  *) echo "unexpected npm $*" >&2; exit 9 ;;
esac
STUB
chmod +x "${T}/bin/npm"

# make_tarball NAME VERSION [EXTRA_JSON]: sets TGZ and INTEGRITY.
make_tarball() {
  rm -rf "${T}/pkg" "${T}/tgz"; mkdir -p "${T}/pkg/package" "${T}/tgz"
  printf '{"name":"%s","version":"%s"%s}\n' "$1" "$2" "${3-}" > "${T}/pkg/package/package.json"
  local file="${1#@}"; file="${file//\//-}-$2.tgz"
  TGZ="${T}/tgz/${file}"
  tar -czf "${TGZ}" -C "${T}/pkg" package
  INTEGRITY="sha512-$(openssl dgst -sha512 -binary "${TGZ}" | base64 -w0)"
}

# run CASE ok|fail PACKAGES VERSION NPMJS_LATEST NPMJS_INTEGRITY GH_VIEW GH_LATEST [DRY_RUN]
# SAME in an integrity argument stands for the tarball's own integrity.
run() {
  local case="$1" expect="$2" rc=0
  : > "${T}/log"; : > "${T}/gho"; rm -f "${T}/log.miss" "${T}/log.cache"
  (cd "${T}" && env PATH="${T}/bin:${PATH}" NPM_LOG="${T}/log" TGZ="${TGZ}" GITHUB_OUTPUT="${T}/gho" \
    PACKAGES="$3" VERSION="$4" NPMJS_LATEST="$5" NPMJS_INTEGRITY="${6//SAME/${INTEGRITY}}" \
    GH_VIEW="${7//SAME/${INTEGRITY}}" GH_LATEST="$8" DRY_RUN="${9:-false}" NPMJS_ATTEMPTS=3 NPMJS_DELAY=0 bash "${script}") > "${T}/out" 2>&1 || rc=$?
  if { [ "${expect}" = ok ] && [ "${rc}" -ne 0 ]; } || { [ "${expect}" = fail ] && [ "${rc}" -eq 0 ]; }; then
    echo "not ok - ${case}: exit ${rc}, expected ${expect}"; cat "${T}/out"; exit 1
  fi
}
published() { grep -c '^publish ' "${T}/log" || true; }
check() {
  if eval "$2"; then pass=$((pass + 1)); echo "ok - $1"; else echo "not ok - $1 ($2)"; cat "${T}/out" "${T}/log"; exit 1; fi
}

P=@singleton-sd/demo-kit
make_tarball "${P}" 1.2.0 ',"publishConfig":{"access":"public","provenance":true}'

run new ok "${P}" "" 1.2.0 SAME E404 E404
check "npmjs latest, not on GitHub Packages: publishes that exact file, provenance off" \
  'grep -q "^pack ${P}@1.2.0 --ignore-scripts " "${T}/log" && grep -q "^publish .*demo-kit-1.2.0.tgz --ignore-scripts --provenance=false --registry https://npm.pkg.github.com --@singleton-sd:registry=https://npm.pkg.github.com$" "${T}/log" && grep -qx "published=${P}@1.2.0" "${T}/gho"'

run cache ok "${P}" "" 1.2.0 SAME E404 E404
check "every npm call uses a fresh cache of its own, never the runner's ~/.npm" \
  '[ "$(sort -u "${T}/log.cache" | wc -l)" = 1 ] && grep -q "/npm-cache$" "${T}/log.cache" && ! grep -q "^${HOME}/.npm" "${T}/log.cache"'

run scope ok "${P}" "" 1.2.0 SAME E404 E404
check "npmjs calls override the scope registry (setup-node maps it to GitHub Packages)" \
  '[ "$(grep -c "registry.npmjs.org/ --@singleton-sd:registry=https://registry.npmjs.org/" "${T}/log")" = 3 ]'

run pinned ok "${P}" 1.2.0 ERR SAME E404 E404
check "version given: npmjs latest is not read" \
  '! grep -q "^view ${P} dist-tags.latest --registry https://registry.npmjs.org/" "${T}/log" && [ "$(published)" = 1 ]'

run tampered fail "${P}" "" 1.2.0 sha512-other E404 E404
check "download does not match npmjs dist.integrity: fails, publishes nothing" \
  '[ "$(published)" = 0 ] && grep -q "npmjs records sha512-other" "${T}/out"'

run missing fail "${P}" 1.2.0 1.2.0 E404 E404 E404
check "version still not on npmjs after the retries: fails" \
  '[ "$(published)" = 0 ] && [ "$(grep -c "^view ${P}@1.2.0 dist.integrity --registry https://registry.npmjs.org/" "${T}/log")" = 3 ] && grep -q "not on npmjs.com after 3 attempts" "${T}/out"'

NPMJS_MISS=2 run cdn-stale ok "${P}" 1.2.0 1.2.0 SAME E404 E404
check "missing on npmjs, then present (CDN cache): waits and publishes" \
  '[ "$(published)" = 1 ] && grep -q "not on npmjs.com yet (attempt 2/3)" "${T}/out"'

run npmjs-error fail "${P}" 1.2.0 1.2.0 ERR E404 E404
check "npmjs lookup error: one error, not 'not on npmjs'" \
  '[ "$(grep -c "::error::" "${T}/out")" = 1 ] && ! grep -q "not on npmjs" "${T}/out"'

run not-sha512 fail "${P}" 1.2.0 1.2.0 null E404 E404
check "npmjs integrity not sha512 (null from a non-registry spec): fails before npm pack" \
  '! grep -q "^pack " "${T}/log"'

run file-spec fail "${P}@file:/tmp/x" "" 1.2.0 SAME E404 E404
check "a name with a spec (name@file:dir): fails before any npm call" '[ ! -s "${T}/log" ]'

run partial fail "${P} @singleton-sd/other-kit" 1.2.0 1.2.0 SAME E404 E404
check "a later package fails: published still names the one that went out" \
  '[ "$(published)" = 1 ] && grep -qx "published=${P}@1.2.0" "${T}/gho"'

run same ok "${P}" "" 1.2.0 SAME SAME 1.2.0
check "already on GitHub Packages, same integrity: skipped" \
  '[ "$(published)" = 0 ] && grep -qx "published=" "${T}/gho"'

run differs fail "${P}" "" 1.2.0 SAME sha512-other 1.2.0
check "already on GitHub Packages with other contents: fails" \
  '[ "$(published)" = 0 ] && grep -q "already on GitHub Packages with other contents" "${T}/out"'

run gh-error fail "${P}" "" 1.2.0 SAME ERR E404
check "GitHub Packages lookup error: fails" '[ "$(published)" = 0 ] && grep -q "::error::npm view" "${T}/out"'

run backport ok "${P}" 1.2.0 1.3.0 SAME "" 1.3.0
check "older than GitHub Packages latest: backport dist-tag" 'grep -q "^publish .* --tag backport$" "${T}/log"'

run prerelease fail "${P}" "" 2.0.0-rc.1 SAME E404 E404
check "npmjs latest not X.Y.Z: fails, pre-releases are not mirrored" '[ "$(published)" = 0 ] && grep -q "Pre-releases are not mirrored" "${T}/out"'

run dry ok "${P}" "" 1.2.0 SAME ERR ERR true
check "dry run: npmjs download and checks only, GitHub Packages never contacted, nothing published" \
  '! grep -q "npm.pkg.github.com" "${T}/log" && [ "$(published)" = 0 ] && grep -qx "published=" "${T}/gho"'

run dry-tampered fail "${P}" "" 1.2.0 sha512-other ERR ERR true
check "dry run still fails on an integrity mismatch" '[ "$(published)" = 0 ]'

run scope-other fail "@other/demo-kit" "" 1.2.0 SAME E404 E404
check "a name outside @singleton-sd/: fails before any npm call" '[ ! -s "${T}/log" ]'

run bad-version fail "${P}" "1.2" 1.2.0 SAME E404 E404
check "version not X.Y.Z: fails before any npm call" '[ ! -s "${T}/log" ]'

make_tarball "${P}" 1.2.0 ',"publishConfig":{"registry":"https://registry.npmjs.org/"}'
run redirect fail "${P}" "" 1.2.0 SAME E404 E404
check "packed publishConfig.registry elsewhere: fails, publishes nothing" '[ "$(published)" = 0 ]'

make_tarball "${P}" 1.2.0
run escape fail "${P}" "" 1.2.0 $'sha512-x\n::stop-commands::t' E404 E404
check "npm output in the error is encoded (.github#197)" '! grep -q "^::stop-commands::" "${T}/out"'

echo "# pass ${pass}"
