#!/usr/bin/env bash
# Resolve where setup-pnpm-node takes Node from (the "Resolve Node version
# source" step of actions/setup-pnpm-node). Inputs come from the environment:
# WORKING_DIRECTORY, NODE_VERSION_FILE, CACHE; outputs go to $GITHUB_OUTPUT.
# Tested by scripts/setup-pnpm-node-resolve.test.sh. Nothing from the version
# file is printed or written to outputs: only its path (#30).
# shellcheck disable=SC2129  # moved unchanged from the action step
set -euo pipefail
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
workdir="${WORKING_DIRECTORY:-.}"
workdir="${workdir%/}"
if [ -z "$workdir" ]; then
  workdir="."
fi
nvmrc_name="${NODE_VERSION_FILE:-.nvmrc}"
nvmrc_path="${workdir}/${nvmrc_name}"
package_json="${workdir}/package.json"
# Both paths must stay inside the workspace (#30): a version file
# outside it would be read by this step and by setup-node.
# shellcheck source=/dev/null
source "${repo_root}/scripts/workspace-path.sh"
check_workspace_path working_directory "${WORKING_DIRECTORY:-.}"
check_relative_path node_version_file "$nvmrc_name"
check_workspace_path node_version_file "$nvmrc_path"
if [ ! -d "$workdir" ]; then
  echo "::error::working_directory ${workdir} does not exist."
  exit 1
fi
workdir_abs="$(cd "$workdir" && pwd)"
workspace_root="$(pwd)"
if [ -n "${GITHUB_WORKSPACE:-}" ] && [ -d "${GITHUB_WORKSPACE}" ]; then
  workspace_root="$(cd "${GITHUB_WORKSPACE}" && pwd)"
fi
lockfile=""
search_abs="$workdir_abs"
while true; do
  if [ -f "${search_abs}/pnpm-lock.yaml" ]; then
    if [ "$search_abs" = "$workspace_root" ]; then
      lockfile="pnpm-lock.yaml"
    else
      lockfile="${search_abs#"${workspace_root}"/}/pnpm-lock.yaml"
    fi
    break
  fi
  if [ "$search_abs" = "$workspace_root" ]; then
    break
  fi
  parent="$(dirname "$search_abs")"
  if [ "$parent" = "$search_abs" ]; then
    break
  fi
  search_abs="$parent"
done
if [ "${CACHE}" = "true" ] && [ -z "$lockfile" ]; then
  echo "::error::No pnpm-lock.yaml found in ${workdir} or a parent directory up to the workspace root. Needed for the pnpm store cache. Set cache to false to skip caching."
  exit 1
fi
versions="${repo_root}/docs/versions.md"

if [ -f "$nvmrc_path" ]; then
  node_source="nvmrc"
  # actions/setup-node parses the file (.nvmrc, .node-version,
  # .tool-versions, mise.toml, package.json). Here we only check that it names a
  # Node version, so setup-node never silently falls back to the
  # runner's Node. The content is not echoed; the path is confined above.
  if ! python3 -I "${repo_root}/scripts/node-version-file-check.py" "$nvmrc_path"; then
    echo "::error::${nvmrc_path} does not name a Node version (empty, comments only, or no node entry)."
    exit 1
  fi
  echo "node-source=${node_source}" >> "$GITHUB_OUTPUT"
  echo "node-version-file=${nvmrc_path}" >> "$GITHUB_OUTPUT"
else
  if [ ! -f "$versions" ]; then
    echo "::error::docs/versions.md is missing; cannot resolve the default Node major."
    exit 1
  fi
  matches="$(grep -E '^default-node:[[:space:]]*[0-9]+[[:space:]]*$' "$versions" || true)"
  count="$(printf '%s\n' "$matches" | grep -c '[^[:space:]]' || true)"
  if [ "$count" -ne 1 ]; then
    echo "::error::docs/versions.md must contain exactly one 'default-node: <major>' line."
    exit 1
  fi
  node_source="default"
  node_version="$(printf '%s\n' "$matches" | awk '{print $2}')"
  echo "node-source=${node_source}" >> "$GITHUB_OUTPUT"
  echo "node-version=${node_version}" >> "$GITHUB_OUTPUT"
  echo "node-version-file=" >> "$GITHUB_OUTPUT"
fi
echo "package-json=${package_json}" >> "$GITHUB_OUTPUT"
echo "lockfile=${lockfile}" >> "$GITHUB_OUTPUT"
echo "Resolved Node source: ${node_source}"
if [ "$node_source" = nvmrc ]; then
  echo "Node version comes from ${nvmrc_path}"
else
  echo "Resolved Node version spec: ${node_version} (docs/versions.md default)"
fi
