#!/usr/bin/env bash
# shellcheck disable=SC2016 # Markdown code marks, not shell expansions
# Runs the run: lines of actions/setup-pnpm-node as they stand in action.yml,
# with the env: of each step (.github#440 step 3).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ACTION="$ROOT/actions/setup-pnpm-node"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/store"
printf '%s\n' '#!/bin/sh' 'if [ "$1" = store ]; then echo "$PNPM_STORE"; exit 0; fi' \
  'if [ "$1" = --version ]; then echo 10.33.4; exit 0; fi' 'exit 2' >"$T/bin/pnpm"
printf '%s\n' '#!/bin/sh' 'if [ "$1" = -v ]; then echo v24.1.0; exit 0; fi' 'exit 2' >"$T/bin/node"
chmod +x "$T/bin/pnpm" "$T/bin/node"

# step <name> KEY=value...: runs that step's line; each KEY replaces the
# value of a name the step has in its env:, or sets what the runner sets.
step() {
  local name="$1" line
  shift
  line="$(python3 -I - "$ACTION/action.yml" "$name" "$@" <<'PY'
import sys, yaml
path, name, *given = sys.argv[1:]
step = next(s for s in yaml.safe_load(open(path))["runs"]["steps"] if s["name"] == name)
assert step["shell"] == "bash", name
runner = ("GITHUB_", "ACTIONS_", "RUNNER_", "AZURE_CLIENT_SECRET")
for pair in given:
    key = pair.split("=", 1)[0]
    assert key in step["env"] or key.startswith(runner), f"{name}: no {key} in its env:"
print(step["run"])
PY
)"
  printf '%s\n' "$line" > "$T/step.sh"
  echo "written earlier" > "$T/summary"
  env -i PATH="$T/bin:$PATH" HOME="$T" GITHUB_ACTION_PATH="$ACTION" \
    GITHUB_STEP_SUMMARY="$T/summary" GITHUB_OUTPUT="$T/output" PNPM_STORE="$T/store" "$@" \
    bash --noprofile --norc -eo pipefail "$T/step.sh" > "$T/out" 2>&1
}
fail() { echo "FAIL $1"; cat "$T/out" "$T/summary"; exit 1; }

python3 -I - "$ACTION/action.yml" <<'PY'
import re, sys, yaml
steps = yaml.safe_load(open(sys.argv[1]))["runs"]["steps"]
form = re.compile(r'bash --noprofile --norc "\$\{GITHUB_ACTION_PATH\}/\.\./\.\./scripts/[a-z-]+\.sh"')
bad = [s["name"] for s in steps if "run" in s and not form.fullmatch(s["run"])]
if bad:
    sys.exit(f"FAIL not one call of a script: {bad}")
order = [
    re.search(r"scripts/([a-z-]+)\.sh", s["run"]).group(1) if "run" in s else s["uses"].split("@")[0]
    for s in steps
]
want = [
    "setup-pnpm-node-reject",
    "setup-pnpm-node-guard",
    "setup-pnpm-node-resolve",
    "pnpm-setup-tmp",
    "pnpm/action-setup",
    "actions/setup-node",
    "actions/setup-node",
    "actions/setup-node",
    "actions/setup-node",
    "setup-pnpm-node-store",
    "setup-pnpm-node-record",
    "setup-pnpm-node-summary",
]
if order != want:
    sys.exit(f"FAIL steps are {order}")
CACHE = {"NODE_DISABLE_COMPILE_CACHE": "1", "DISABLE_V8_COMPILE_CACHE": "1"}
NODE = "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0"
rest = [
    {"shell": "bash", "env": {"FORBIDDEN_VERSION": "${{ inputs.version }}"}},
    {"id": "guard", "shell": "bash", "env": {"WORKING_DIRECTORY": "${{ inputs.working_directory }}"}},
    {
        "id": "resolve",
        "shell": "bash",
        "env": {
            "WORKING_DIRECTORY": "${{ inputs.working_directory }}",
            "NODE_VERSION_FILE": "${{ inputs.node_version_file }}",
            "CACHE": "${{ inputs.cache }}",
        },
    },
    {"shell": "bash", "env": {}},
    {
        "env": {"TMPDIR": "${{ runner.temp }}/pnpm-setup-tmp"},
        "with": {
            "package_json_file": "${{ steps.resolve.outputs.package-json }}",
            "run_install": False,
        },
    },
    {
        "if": "${{ steps.resolve.outputs.node-source == 'nvmrc' && inputs.cache == 'true' }}",
        "env": {},
        "with": {
            "node-version-file": "${{ steps.resolve.outputs.node-version-file }}",
            "cache": "pnpm",
            "cache-dependency-path": "${{ steps.resolve.outputs.lockfile }}",
        },
    },
    {
        "if": "${{ steps.resolve.outputs.node-source == 'nvmrc' && inputs.cache != 'true' }}",
        "env": {},
        "with": {
            "node-version-file": "${{ steps.resolve.outputs.node-version-file }}",
            "package-manager-cache": False,
        },
    },
    {
        "if": "${{ steps.resolve.outputs.node-source == 'default' && inputs.cache == 'true' }}",
        "env": {},
        "with": {
            "node-version": "${{ steps.resolve.outputs.node-version }}",
            "cache": "pnpm",
            "cache-dependency-path": "${{ steps.resolve.outputs.lockfile }}",
        },
    },
    {
        "if": "${{ steps.resolve.outputs.node-source == 'default' && inputs.cache != 'true' }}",
        "env": {},
        "with": {
            "node-version": "${{ steps.resolve.outputs.node-version }}",
            "package-manager-cache": False,
        },
    },
    {"if": "${{ inputs.cache == 'true' }}", "env": {}, "shell": "bash"},
    {"id": "record-node", "env": {}, "shell": "bash"},
    {
        "shell": "bash",
        "env": {
            "PNPM_VERSION": "${{ steps.guard.outputs.pnpm-version }}",
            "NODE_VERSION": "${{ steps.record-node.outputs.node-version }}",
            "NODE_SOURCE": "${{ steps.resolve.outputs.node-source }}",
            "NODE_VERSION_FILE": "${{ inputs.node_version_file }}",
            "ACTION_REF": "${{ github.action_ref }}",
            "ACTION_PATH": "${{ github.action_path }}",
            "WORKFLOW_REF": "${{ github.workflow_ref }}",
            "HEAD_SHA": "${{ github.sha }}",
        },
    },
]
for step, expected in zip(steps, rest):
    got = {k: v for k, v in step.items() if k not in ("name", "run", "uses")}
    want_rest = {**expected, "env": {**CACHE, **expected["env"]}}
    if got != want_rest:
        sys.exit(f"FAIL {step['name']}: {got}")
PY

R="Reject version override"
step "$R" FORBIDDEN_VERSION= || fail "reject empty"
if step "$R" FORBIDDEN_VERSION=9; then fail "reject a version"; fi
grep -q 'Do not pass a version input' "$T/out" || fail "reject message"

TMP="Prepare pnpm temp folder"
step "$TMP" RUNNER_TEMP="$T/runner-temp" || fail "pnpm tmp"
[ -f "$T/runner-temp/pnpm-setup-tmp/package.json" ] || fail "pnpm tmp package.json"

S="Ensure pnpm store directory"
step "$S" || fail "store"
[ -d "$T/store" ] || fail "store dir"

REC="Record resolved Node version"
: >"$T/output"
step "$REC" GITHUB_OUTPUT="$T/output" || fail "record"
grep -qx 'node-version=24.1.0' "$T/output" || fail "record output"
grep -q 'Resolved Node version: 24.1.0' "$T/out" || fail "record log"
grep -q 'Resolved pnpm version (runtime): 10.33.4' "$T/out" || fail "record pnpm"

W="Write job summary"
facts=(
  PNPM_VERSION=10.33.4
  NODE_VERSION=24.1.0
  NODE_SOURCE=nvmrc
  NODE_VERSION_FILE=.nvmrc
  ACTION_REF=v1
  ACTION_PATH=/a
  WORKFLOW_REF=o/r/.github/workflows/x.yml@refs/heads/main
  HEAD_SHA=abc
)
step "$W" "${facts[@]}" || fail "summary nvmrc"
diff "$T/summary" - <<'MD' || fail "summary nvmrc text"
written earlier
## setup-pnpm-node

- pnpm: `10.33.4`
- node: `24.1.0` (source: `.nvmrc`)
- action_ref: `v1`
- action_path: `/a`
- workflow_ref: `o/r/.github/workflows/x.yml@refs/heads/main`
- sha: `abc`

MD
step "$W" "${facts[@]}" NODE_SOURCE=default ACTION_REF= || fail "summary default"
grep -q 'source: `default (docs/versions.md)`' "$T/summary" || fail "default source label"
grep -q 'action_ref: `(empty; local path, see action_path)`' "$T/summary" || fail "empty action_ref"
if step "$W" "${facts[@]}" GITHUB_STEP_SUMMARY=; then fail "summary without a file must stop"; fi
[ "$(cat "$T/out")" = "::error::GITHUB_STEP_SUMMARY is not set." ] || fail "message without a summary file"
echo "setup-pnpm-node: every step calls its script, with the same checks, messages and summary"
