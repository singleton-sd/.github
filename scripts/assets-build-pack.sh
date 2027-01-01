#!/usr/bin/env bash
# actions/assets-build: pack the npm tarball and catalog archive.
set -euo pipefail
# Encode %, CR and LF for the workflow command (.github#197).
shown="${DIST_PATH//'%'/%25}"; shown="${shown//$'\r'/%0D}"; shown="${shown//$'\n'/%0A}"
case "${DIST_PATH}" in
  /* | *..*) echo "::error::dist_path must stay inside working_directory (got '${shown}')."; exit 1 ;;
esac
[ -d "${DIST_PATH}" ] || { echo "::error::${shown} does not exist after pnpm run build."; exit 1; }
out="${RUNNER_TEMP}/assets-publish"
rm -rf "${out}"
mkdir -p "${out}/site"
# --ignore-scripts: the build above already ran; pack runs no lifecycle script.
packed="$(npm pack --ignore-scripts --pack-destination "${out}" | tail -n1)"
[ "${packed}" = "${TARBALL}" ] || { echo "::error::npm pack wrote ${packed}, not ${TARBALL}."; exit 1; }
if [ -n "$(find "${DIST_PATH}" -type l -print -quit)" ]; then
  echo "::error::${shown} contains a symlink; the catalog must be regular files."
  exit 1
fi
cp -R "${DIST_PATH}/." "${out}/site/"
tar -czf "${out}/${ARCHIVE}" -C "${out}/site" .
(cd "${out}" && sha256sum "${ARCHIVE}" > "${ARCHIVE}.sha256")
ls -la "${out}"
