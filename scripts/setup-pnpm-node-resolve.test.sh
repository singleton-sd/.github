#!/usr/bin/env bash
# Tests scripts/setup-pnpm-node-resolve.sh, the "Resolve Node version source"
# step of actions/setup-pnpm-node (#30 follow-up). Each refusal is checked by
# its error text, so a case cannot pass because something else failed, and
# nothing from a refused version file may reach the log or $GITHUB_OUTPUT.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/setup-pnpm-node-resolve.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
MARKER="CONTENT-MARKER-7f3a"
fails=0

# run_case <name> <want exit> <want text> <working_directory> <node_version_file> <cache>
# Runs the script from a fresh workspace $TMP/<name>/ws prepared by setup_<name>.
run_case() {
  local name="$1" want="$2" text="$3" wd="$4" vf="$5" cache="$6" got=0
  local ws="$TMP/$name/ws"
  local out="$TMP/$name/github_output" log="$TMP/$name/log"
  : > "$out"
  (
    cd "$ws"
    GITHUB_WORKSPACE="$ws" GITHUB_OUTPUT="$out" WORKING_DIRECTORY="$wd" \
      NODE_VERSION_FILE="$vf" CACHE="$cache" bash "${RESOLVE:-$SCRIPT}"
  ) > "$log" 2>&1 || got=$?
  if [ "$got" -ne "$want" ]; then
    echo "FAIL $name: exit $got, want $want"; sed 's/^/  | /' "$log"; fails=1; return
  fi
  if ! grep -qF -- "$text" "$log" "$out"; then
    echo "FAIL $name: no '$text' in the log or outputs"; sed 's/^/  | /' "$log"; fails=1; return
  fi
  if grep -qF -- "$MARKER" "$log" "$out"; then
    echo "FAIL $name: version file content reached the log or outputs"; fails=1; return
  fi
  echo "ok $name"
}

ws() { mkdir -p "$TMP/$1/ws"; echo "$TMP/$1/ws"; }

# Accepted
w="$(ws nvmrc)"; printf '24 # %s\n' "$MARKER" > "$w/.nvmrc"
run_case nvmrc 0 "node-version-file=./.nvmrc" . .nvmrc false
grep -qx "node-source=nvmrc" "$TMP/nvmrc/github_output" || { echo "FAIL nvmrc: node-source"; fails=1; }

w="$(ws package-json)"; mkdir -p "$w/app"; printf '{"engines":{"node":">=22"},"description":"%s"}' "$MARKER" > "$w/app/package.json"
run_case package-json 0 "node-version-file=app/package.json" app package.json false

w="$(ws mise)"; printf '[tools]\nnode = "22" # %s\n' "$MARKER" > "$w/mise.toml"
run_case mise 0 "node-version-file=./mise.toml" . mise.toml false

w="$(ws root-file-from-subdir)"; mkdir -p "$w/apps/web"; echo 22 > "$w/.nvmrc"
run_case root-file-from-subdir 0 "node-version-file=apps/web/../../.nvmrc" apps/web ../../.nvmrc false

w="$(ws default)"
run_case default 0 "node-source=default" . .nvmrc false
grep -Eq '^node-version=[0-9]+$' "$TMP/default/github_output" || { echo "FAIL default: node-version"; fails=1; }

w="$(ws lockfile-in-parent)"; mkdir -p "$w/apps/web"; : > "$w/pnpm-lock.yaml"; echo 22 > "$w/apps/web/.nvmrc"
run_case lockfile-in-parent 0 "lockfile=pnpm-lock.yaml" apps/web .nvmrc true

# Refused: the file names no Node version (content never echoed)
w="$(ws comments-only)"; printf '# %s\n\n' "$MARKER" > "$w/.nvmrc"
run_case comments-only 1 "does not name a Node version" . .nvmrc false

w="$(ws empty)"; : > "$w/.nvmrc"
run_case empty 1 "does not name a Node version" . .nvmrc false

w="$(ws package-json-no-node)"; printf '{"name":"%s"}' "$MARKER" > "$w/package.json"
run_case package-json-no-node 1 "does not name a Node version" . package.json false

w="$(ws volta-extends)"; printf '{"volta":{"extends":"../%s/package.json","node":"22"}}' "$MARKER" > "$w/package.json"
run_case volta-extends 1 "does not name a Node version" . package.json false

w="$(ws tool-versions-no-node)"; printf 'pnpm 10.0.0 # %s\n' "$MARKER" > "$w/.tool-versions"
run_case tool-versions-no-node 1 "does not name a Node version" . .tool-versions false

# Refused: confinement. Each outside file is valid ("24"), so only the
# confinement check can stop it; without that check the step would pass.
mkdir -p "$TMP/outside"; printf '24 # %s\n' "$MARKER" > "$TMP/outside/.nvmrc"

ws escape-relative >/dev/null
run_case escape-relative 1 "node_version_file resolves outside the workspace" . ../../outside/.nvmrc false

w="$(ws escape-symlink)"; ln -s "$TMP/outside/.nvmrc" "$w/.nvmrc"
run_case escape-symlink 1 "node_version_file resolves outside the workspace" . .nvmrc false

w="$(ws escape-workdir)"; mkdir -p "$TMP/outside2"; ln -s "$TMP/outside2" "$w/linked"; printf '24 # %s\n' "$MARKER" > "$TMP/outside2/.nvmrc"
run_case escape-workdir 1 "working_directory resolves outside the workspace" linked .nvmrc false

ws absolute >/dev/null
run_case absolute 1 "node_version_file must be a path relative to the workspace" . "$TMP/outside/.nvmrc" false

ws odd-chars >/dev/null
run_case odd-chars 1 "node_version_file may only contain" . '.nvmrc;id' false

# Refused: other inputs
ws missing-workdir >/dev/null
run_case missing-workdir 1 "working_directory nope does not exist" nope .nvmrc false

w="$(ws cache-without-lockfile)"; echo 22 > "$w/.nvmrc"
run_case cache-without-lockfile 1 "No pnpm-lock.yaml found" . .nvmrc true

# The lockfile search stops at the workspace root: a lockfile just above the
# workspace is not used.
w="$(ws lockfile-above-workspace)"; echo 22 > "$w/.nvmrc"; : > "$TMP/lockfile-above-workspace/pnpm-lock.yaml"
run_case lockfile-above-workspace 1 "No pnpm-lock.yaml found" . .nvmrc true
if [ -s "$TMP/lockfile-above-workspace/github_output" ]; then
  echo "FAIL lockfile-above-workspace: wrote outputs"; fails=1
fi

# docs/versions.md refusals, against a copy of the action repo's layout.
docs_case() {
  local name="$1" content="$2" text="$3" repo="$TMP/$1/repo"
  mkdir -p "$repo/scripts" "$repo/docs"
  cp "$ROOT/scripts/setup-pnpm-node-resolve.sh" "$ROOT/scripts/workspace-path.sh" \
    "$ROOT/scripts/node-version-file-check.py" "$repo/scripts/"
  if [ "$content" != MISSING ]; then
    printf '%b' "$content" > "$repo/docs/versions.md"
  fi
  ws "$name" >/dev/null
  RESOLVE="$repo/scripts/setup-pnpm-node-resolve.sh" run_case "$name" 1 "$text" . .nvmrc false
  if grep -q '^node-version=' "$TMP/$name/github_output"; then
    echo "FAIL $name: wrote node-version"; fails=1
  fi
}
docs_case docs-missing MISSING "docs/versions.md is missing"
docs_case docs-no-default '# Versions\n\nnode: 24\n' "must contain exactly one 'default-node: <major>' line"
docs_case docs-two-defaults 'default-node: 22\ndefault-node: 24\n' "must contain exactly one 'default-node: <major>' line"
docs_case docs-not-a-major 'default-node: lts\n' "must contain exactly one 'default-node: <major>' line"

# A refusal writes no node-version-file output that setup-node could use.
for c in comments-only escape-relative escape-symlink absolute; do
  if grep -q '^node-version-file=.' "$TMP/$c/github_output"; then
    echo "FAIL $c: wrote node-version-file"; fails=1
  fi
done

if [ "$fails" -ne 0 ]; then
  echo "setup-pnpm-node-resolve tests failed"
  exit 1
fi
echo "All setup-pnpm-node-resolve tests passed"
