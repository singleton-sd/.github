#!/usr/bin/env bash
# Confine caller-supplied path inputs to the workspace (#30).
#
# Source it and call:
#   check_relative_path  <input name> <value>
#     non-empty, not absolute, only [A-Za-z0-9._@+/-]
#   check_workspace_path <input name> <value> [<base dir>]
#     the path must resolve inside the base directory (default:
#     GITHUB_WORKSPACE, else the current directory) after '..' and symlinks
#     are resolved. '..' is fine while the result stays inside, e.g.
#     apps/web/../../.nvmrc for a root .nvmrc. An absolute path is accepted
#     only when it is inside the base (e.g. ${{ github.workspace }}/site).
#   workspace_relative_path <value> [<base dir>]
#     prints the folder a shell `cd <value>` from the base lands in, resolved
#     and relative to the base ('.', 'packages/a'): what a later job on
#     another runner can join to its own checkout. Refuses one outside the
#     base. Run check_workspace_path first (.github#345).
# or run it:  bash workspace-path.sh <name> <value> [<name> <value> ...]
# On failure it prints ::error:: and exits 1. Resolution uses python3 so it
# works on Linux and macOS runners alike (BSD realpath has no -m).
#
# pages-build.yml, pages-build-app-config.yml and pages-deploy.yml carry an
# inline copy of these functions (they run before any helper checkout);
# scripts/workspace-path.test.sh runs those copies against the same cases.

check_path_chars() {
  local name="$1" value="$2"
  if [ -z "$value" ]; then
    echo "::error::${name} is empty." >&2
    exit 1
  fi
  if [[ ! "$value" =~ ^[A-Za-z0-9._@+/-]+$ ]]; then
    echo "::error::${name} may only contain letters, digits, '.', '_', '@', '+', '-' and '/'." >&2
    exit 1
  fi
}

check_relative_path() {
  local name="$1" value="$2"
  check_path_chars "$name" "$value"
  case "$value" in
    /*)
      echo "::error::${name} must be a path relative to the workspace, not an absolute path." >&2
      exit 1
      ;;
  esac
}

check_workspace_path() {
  local name="$1" value="$2" base="${3:-${GITHUB_WORKSPACE:-$PWD}}"
  # An absolute path under the base is checked from the base on, so unusual
  # characters in the runner's own workspace path do not matter.
  case "$value" in
    "${base%/}" | "${base%/}"/) check_path_chars "$name" "." ;;
    "${base%/}"/*) check_path_chars "$name" "${value#"${base%/}"/}" ;;
    *) check_path_chars "$name" "$value" ;;
  esac
  if ! python3 -I -c '
import os, sys
base = os.path.realpath(sys.argv[1])
path = os.path.realpath(os.path.join(base, sys.argv[2]))
sys.exit(0 if path == base or path.startswith(base.rstrip(os.sep) + os.sep) else 1)
' "$base" "$value"; then
    echo "::error::${name} resolves outside the workspace." >&2
    exit 1
  fi
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -euo pipefail
  if [ $(($# % 2)) -ne 0 ] || [ $# -eq 0 ]; then
    echo "usage: workspace-path.sh <name> <value> [<name> <value> ...]" >&2
    exit 2
  fi
  while [ $# -gt 0 ]; do
    check_workspace_path "$1" "$2"
    shift 2
  done
  echo "OK workspace paths"
fi

# After the run block: scripts/workspace-path.test.sh compares the functions
# above with the inline copies in the pages workflows, which don't need this.
workspace_relative_path() {
  local value="$1" base="${2:-${GITHUB_WORKSPACE:-$PWD}}"
  python3 -I -c '
import os, sys
base, value = sys.argv[1], sys.argv[2]
real = os.path.realpath(base)
# The folder a shell cd lands in (plan works there): ".." applied to the
# text first, or, when that folder does not exist, the physical path, as
# bash does. check_workspace_path resolves symlinks first.
logical = os.path.normpath(os.path.join(base, value))
path = os.path.realpath(logical if os.path.isdir(logical) else os.path.join(base, value))
rel = os.path.relpath(path, real)
if rel == os.pardir or rel.startswith(os.pardir + os.sep):
    sys.exit("::error::the path is not inside the workspace.")
print(rel)
' "$base" "$value"
}
