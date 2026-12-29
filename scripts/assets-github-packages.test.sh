#!/usr/bin/env bash
# Tests for scripts/assets-github-packages.sh (.github#270) with a stub npm.
# check() evals its condition later, so the conditions are single-quoted on purpose.
# shellcheck disable=SC2016
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="${here}/assets-github-packages.sh"
T="$(mktemp -d)"
trap 'rm -rf "${T}"' EXIT
pass=0

mkdir -p "${T}/bin"
# Stub npm. NPMJS_VIEW / GH_VIEW / GH_LATEST: a value, '' (exists, no such
# version), E404 or ERR. Every call is logged one per line.
cat > "${T}/bin/npm" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${NPM_LOG}"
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
    if [ "${registry}" = https://registry.npmjs.org/ ]; then answer "${NPMJS_VIEW}"
    elif [ "$3" = dist-tags.latest ]; then answer "${GH_LATEST}"
    else answer "${GH_VIEW}"; fi ;;
  publish)
    [ -z "${PUBLISH_OUT-}" ] || printf '%b\n' "${PUBLISH_OUT}"
    # npm writes its warn and notice lines to stderr.
    [ -z "${PUBLISH_ERR-}" ] || printf '%b\n' "${PUBLISH_ERR}" >&2
    exit "${PUBLISH_RC:-0}" ;;
  *) echo "unexpected npm $*" >&2; exit 9 ;;
esac
STUB
chmod +x "${T}/bin/npm"

# make_tarball DIR NAME VERSION [EXTRA_JSON]
make_tarball() {
  local dir="$1" name="$2" version="$3" extra="${4-}"
  rm -rf "${dir}" "${T}/pkg"; mkdir -p "${dir}/site" "${T}/pkg/package"
  printf '{"name":"%s","version":"%s"%s}\n' "${name}" "${version}" "${extra}" > "${T}/pkg/package/package.json"
  local file="${name#@}"; file="${file//\//-}-${version}.tgz"
  # POSIX ustar, as npm pack writes (lib-publish-verify refuses GNU format).
  tar --format=ustar -czf "${dir}/${file}" -C "${T}/pkg" package
  printf 'sha512-%s' "$(openssl dgst -sha512 -binary "${dir}/${file}" | base64 -w0)"
}

# run CASE EXPECT(ok|fail) PRIVATE NPMJS GH GH_LATEST [NAME] [EXTRA_JSON]
# Leaves the log in ${T}/log, stderr+stdout in ${T}/out, outputs in ${T}/gho.
run() {
  local case="$1" expect="$2" private="$3" npmjs="$4" gh="$5" latest="$6"
  local name="${7:-@singleton-sd/demo-assets}" extra="${8-}"
  INTEGRITY="$(make_tarball "${T}/art" "${name}" 1.2.0 "${extra}")"
  npmjs="${npmjs//SAME/${INTEGRITY}}"; gh="${gh//SAME/${INTEGRITY}}"
  : > "${T}/log"; : > "${T}/gho"; rm -rf "${T}/tmp"; mkdir "${T}/tmp"
  local rc=0
  (cd "${T}" && env PATH="${T}/bin:${PATH}" NPM_LOG="${T}/log" NAME="${name}" VERSION=1.2.0 \
    ARTIFACT_DIR="${T}/art" REPO_PRIVATE="${private}" GITHUB_OUTPUT="${T}/gho" \
    NPMJS_VIEW="${npmjs}" GH_VIEW="${gh}" GH_LATEST="${latest}" NPM_PUBLISH="${NPM_PUBLISH_IN:-true}" \
    NPMJS_ATTEMPTS=3 NPMJS_DELAY=0 PUBLISH_OUT="${PUBLISH_OUT-}" PUBLISH_ERR="${PUBLISH_ERR-}" PUBLISH_RC="${PUBLISH_RC:-0}" TMPDIR="${T}/tmp" \
    bash "${SCRIPT:-${script}}") > "${T}/out" 2> "${T}/err" || rc=$?
  # The stdout stream alone keeps its order in ${T}/stdout; ${T}/out has both.
  cp "${T}/out" "${T}/stdout"; cat "${T}/err" >> "${T}/out"
  if { [ "${expect}" = ok ] && [ "${rc}" -ne 0 ]; } || { [ "${expect}" = fail ] && [ "${rc}" -eq 0 ]; }; then
    echo "not ok - ${case}: exit ${rc}, expected ${expect}"; cat "${T}/out"; exit 1
  fi
}
published() { grep -c '^publish ' "${T}/log" || true; }
check() { # CASE CONDITION-DESCRIPTION, then test via the caller's exit status
  if eval "$2"; then pass=$((pass + 1)); echo "ok - $1"; else echo "not ok - $1 ($2)"; cat "${T}/out" "${T}/log"; exit 1; fi
}

run private-new ok true ERR E404 E404
check "private repo: never asks npmjs, publishes with no tag" \
  '! grep -q registry.npmjs.org "${T}/log" && [ "$(published)" = 1 ] && grep -q "^publish .*--registry https://npm.pkg.github.com --@singleton-sd:registry=https://npm.pkg.github.com$" "${T}/log" && grep -qx published=true "${T}/gho"'

run unknown-visibility ok "" ERR E404 E404
check "unknown visibility: no npmjs lookup, publishes to GitHub Packages" \
  '! grep -q registry.npmjs.org "${T}/log" && [ "$(published)" = 1 ]'

run public-same ok false SAME E404 E404
check "public repo, same bytes on npmjs: publishes" \
  '[ "$(published)" = 1 ] && grep -q "matches npmjs.com" "${T}/out"'

run public-scope ok false SAME E404 E404
check "npmjs lookup overrides the scope's registry (setup-node maps it to GitHub Packages)" \
  'grep -q "^view @singleton-sd/demo-assets@1.2.0 dist.integrity --registry https://registry.npmjs.org/ --@singleton-sd:registry=https://registry.npmjs.org/" "${T}/log"'

run public-differs fail false sha512-other E404 E404
check "public repo, other bytes on npmjs: fails, publishes nothing" \
  '[ "$(published)" = 0 ] && grep -q "would serve different contents" "${T}/out"'

run public-no-package fail false E404 E404 E404
check "public repo, package still not on npmjs after the retries: fails, publishes nothing" \
  '[ "$(published)" = 0 ] && [ "$(grep -c "^view .*registry.npmjs.org" "${T}/log")" = 3 ] && grep -q "not on npmjs.com yet" "${T}/out"'

run public-no-version fail false "" E404 E404
check "public repo, version still not on npmjs (stale CDN): fails, publishes nothing" \
  '[ "$(published)" = 0 ] && grep -q "Re-run failed jobs" "${T}/out"'

NPM_PUBLISH_IN=false run public-opt-out ok false "" E404 E404
check "public repo with npm_publish false: one lookup, notice, publishes" \
  '[ "$(published)" = 1 ] && [ "$(grep -c "^view .*registry.npmjs.org" "${T}/log")" = 1 ] && grep -q "::notice::.*npm_publish is false" "${T}/out"'

run public-npmjs-error fail false ERR E404 E404
check "public repo, npmjs lookup error: fails, publishes nothing" \
  '[ "$(published)" = 0 ] && grep -q "::error::npm view .* failed" "${T}/out"'

run gh-same ok true ERR SAME 1.2.0
check "already on GitHub Packages with the same integrity: no-op" \
  '[ "$(published)" = 0 ] && grep -qx published=false "${T}/gho"'

run gh-differs fail true ERR sha512-other 1.2.0
check "already on GitHub Packages with other contents: fails" \
  '[ "$(published)" = 0 ] && grep -q "already on GitHub Packages with other contents" "${T}/out"'

run gh-error fail true ERR ERR E404
check "GitHub Packages lookup error: fails, publishes nothing" \
  '[ "$(published)" = 0 ]'

run backport ok true ERR "" 1.3.0
check "older than GitHub Packages latest: backport dist-tag" \
  'grep -q "^publish .* --tag backport$" "${T}/log"'

run newer ok true ERR "" 1.1.9
check "newer than latest: no dist-tag" \
  '[ "$(published)" = 1 ] && ! grep -q -- "--tag" "${T}/log"'

run latest-prerelease ok true ERR "" 1.0.0-rc.1
check "latest not X.Y.Z: warning, publishes with no dist-tag" \
  '[ "$(published)" = 1 ] && ! grep -q -- "--tag" "${T}/log" && grep -q "::warning::" "${T}/out"'

run wrong-scope fail true ERR E404 E404 @other/demo-assets
check "a name outside @singleton-sd/: fails before any lookup" \
  '[ ! -s "${T}/log" ]'

run redirect fail true ERR E404 E404 @singleton-sd/demo-assets ',"publishConfig":{"registry":"https://registry.npmjs.org/"}'
check "publishConfig.registry other than GitHub Packages: fails before any lookup" \
  '[ ! -s "${T}/log" ]'

run provenance fail true ERR E404 E404 @singleton-sd/demo-assets ',"publishConfig":{"access":"public","provenance":true}'
check "publishConfig.provenance: fails before any lookup (no id-token, GitHub Packages takes none)" \
  '[ ! -s "${T}/log" ] && grep -q "remove publishConfig.provenance" "${T}/out"'

run access-public ok true ERR E404 E404 @singleton-sd/demo-assets ',"publishConfig":{"access":"public"}'
check "publishConfig.access public (every asset repo has it): publishes" \
  '[ "$(published)" = 1 ]'

run escape fail false $'sha512-x\n::stop-commands::t' E404 E404
check "npm output in the error is encoded (.github#197)" \
  '! grep -q "^::stop-commands::" "${T}/out"'

# The workflow commands the runner would read in the step's output.
# commands [out|stdout|err]: the workflow commands the runner reads there.
commands() {
  node -e 'import(process.argv[1]).then((m) => console.log(m.runnerCommands(require("fs").readFileSync(process.argv[2], "utf8")).join(" ")))' \
    "${here}/workflow-command.mjs" "${T}/${1:-out}"
}
# shellcheck disable=SC2034 # read by the check conditions, which run through eval
MATCHERS="remove-matcher remove-matcher remove-matcher"

# npm publish prints caller manifest values (a warning quotes `bin`): it runs
# with workflow commands stopped and setup-node's matchers removed (.github#395).
PUBLISH_OUT='::error::spoofed\nx\r::warning::cr' \
  PUBLISH_ERR='npm warn package-json No bin file found at ##[warning]pwned\nnpm warn x(1,1): error TS1: forged' \
  run publish-output ok true ERR E404 E404
check "npm publish output runs no workflow command" \
  '[ "$(commands stdout)" = "${MATCHERS} stop-commands resume" ] && [ -z "$(commands err)" ] && grep -q pwned "${T}/out" && grep -qx published=true "${T}/gho"'

PUBLISH_OUT='##[error]fake' PUBLISH_RC=2 run publish-fails fail true ERR E404 E404
# The error must follow the resume on the same stream (stdout), or the
# runner may read it while commands are still stopped.
check "a failed npm publish resumes commands, then errors, and leaves no temp file" \
  '[ "$(commands stdout)" = "${MATCHERS} stop-commands resume error" ] && [ -z "$(commands err)" ] && grep -q "::error::npm publish failed for @singleton-sd/demo-assets@1.2.0" "${T}/out" && ! grep -q published=true "${T}/gho" && [ -z "$(ls -A "${T}/tmp")" ]'

# A commands-stopped.mjs that exits 0 without running npm must not count as
# a publish: the script's own directory, with that one file replaced.
mkdir -p "${T}/noop"
for f in assets-github-packages.sh lib-publish-verify.mjs npm-backport-tag.sh; do ln -s "${here}/${f}" "${T}/noop/${f}"; done
echo '// does nothing' > "${T}/noop/commands-stopped.mjs"
SCRIPT="${T}/noop/assets-github-packages.sh" run publish-noop fail true ERR E404 E404
check "a wrapper that exits 0 without running npm fails the step" \
  '[ "$(published)" = 0 ] && grep -q "^::error::npm publish did not run" "${T}/stdout" && [ -z "$(commands err)" ] && ! grep -q published=true "${T}/gho"'

echo "# pass ${pass}"
