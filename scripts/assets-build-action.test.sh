#!/usr/bin/env bash
# shellcheck disable=SC2016 # Markdown code marks, not shell expansions
# Runs the run: lines of actions/assets-build as they stand in action.yml,
# with the env: of each step (.github#440 step 3).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ACTION="$ROOT/actions/assets-build"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/pkg/dist" "$T/runner" "$T/ws"
echo catalog > "$T/pkg/dist/index.html"
git -C "$T/ws" init -q
git -C "$T/ws" -c user.email=a@b -c user.name=t commit --allow-empty -q -m init
built="$(git -C "$T/ws" rev-parse HEAD)"
printf '%s\n' '#!/bin/sh' 'echo "$*" >> "$T/pnpm-args"' 'exit 0' >"$T/bin/pnpm"
printf '%s\n' '#!/bin/sh' 'echo "$*" >> "$T/node-args"' 'exit 0' >"$T/bin/node"
printf '%s\n' '#!/bin/sh' 'dest=' 'while [ $# -gt 0 ]; do' \
  '  case "$1" in --pack-destination) dest="$2"; shift 2 ;; *) shift ;; esac' \
  'done' ': "${dest:?}"' 'touch "$dest/$TARBALL"' 'echo "$TARBALL"' >"$T/bin/npm"
chmod +x "$T/bin/pnpm" "$T/bin/node" "$T/bin/npm"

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
  env -i PATH="$T/bin:$PATH" HOME="$T" T="$T" GITHUB_ACTION_PATH="$ACTION" \
    GITHUB_STEP_SUMMARY="$T/summary" GITHUB_OUTPUT="$T/output" "$@" \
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
    "actions/setup-node",
    "assets-build-plan",
    "./.github-workflows-src/actions/setup-pnpm-node",
    "assets-build-install",
    "assets-build-build",
    "assets-build-pack",
    "assets-build-verify",
    "actions/upload-artifact",
    "assets-build-summary",
]
if order != want:
    sys.exit(f"FAIL steps are {order}")
CACHE = {"NODE_DISABLE_COMPILE_CACHE": "1", "DISABLE_V8_COMPILE_CACHE": "1"}
NODE = "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce"
PNPM = "./.github-workflows-src/actions/setup-pnpm-node"
UPLOAD = "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9"
rest = [
    {"with": {"node-version": 24, "package-manager-cache": False}, "env": {}},
    {
        "id": "plan",
        "shell": "bash",
        "env": {
            "DRY_RUN": "${{ inputs.dry_run }}",
            "TAG": "${{ inputs.tag }}",
            "WORKING_DIRECTORY": "${{ inputs.working_directory }}",
            "DEFAULT_BRANCH": "${{ inputs.default_branch }}",
        },
    },
    {"with": {"working_directory": "${{ inputs.working_directory }}"}, "env": {}},
    {"shell": "bash", "working-directory": "${{ inputs.working_directory }}", "env": {}},
    {
        "shell": "bash",
        "working-directory": "${{ inputs.working_directory }}",
        "env": {"CI": "true"},
    },
    {
        "shell": "bash",
        "working-directory": "${{ inputs.working_directory }}",
        "env": {
            "DIST_PATH": "${{ inputs.dist_path }}",
            "TARBALL": "${{ steps.plan.outputs.tarball }}",
            "ARCHIVE": "${{ steps.plan.outputs.archive }}",
        },
    },
    {
        "shell": "bash",
        "env": {
            "ARTIFACT_DIR": "${{ runner.temp }}/assets-publish",
            "NAME": "${{ steps.plan.outputs.name }}",
            "VERSION": "${{ steps.plan.outputs.version }}",
            "TARBALL": "${{ steps.plan.outputs.tarball }}",
            "ARCHIVE": "${{ steps.plan.outputs.archive }}",
        },
    },
    {
        "with": {
            "name": "${{ inputs.artifact }}",
            "path": "${{ runner.temp }}/assets-publish/",
            "if-no-files-found": "error",
            "retention-days": 7,
            "include-hidden-files": True,
        },
        "env": {},
    },
    {
        "if": "${{ always() }}",
        "shell": "bash",
        "env": {
            "NAME": "${{ steps.plan.outputs.name }}",
            "VERSION": "${{ steps.plan.outputs.version }}",
            "WORKFLOW_REF": "${{ github.workflow_ref }}",
        },
    },
]
for step, expected in zip(steps, rest):
    got = {k: v for k, v in step.items() if k not in ("name", "run", "uses")}
    want_rest = {**expected, "env": {**CACHE, **expected["env"]}}
    if got != want_rest:
        sys.exit(f"FAIL {step['name']}: {got}")
if steps[0]["uses"] != NODE:
    sys.exit(f"FAIL setup-node pin: {steps[0]['uses']}")
if steps[2]["uses"] != PNPM:
    sys.exit(f"FAIL setup-pnpm-node uses: {steps[2]['uses']}")
if steps[7]["uses"] != UPLOAD:
    sys.exit(f"FAIL upload-artifact pin: {steps[7]['uses']}")
PY

step "Plan" DRY_RUN=true TAG= WORKING_DIRECTORY=. DEFAULT_BRANCH=main || fail "plan"
grep -q 'scripts/assets-publish.mjs plan' "$T/node-args" || fail "plan must run assets-publish.mjs plan"

step "Install" || fail "install"
grep -qx 'install --frozen-lockfile' "$T/pnpm-args" || fail "install args"

: > "$T/pnpm-args"
step "Validate, test and build" CI=true || fail "build"
diff "$T/pnpm-args" - <<'ARGS' || fail "build args"
run --if-present validate
run --if-present test
run build
ARGS

v=$'x\r\n::stop-commands::y%'
enc='x%0D%0A::stop-commands::y%25'
if (cd "$T/pkg" && step "Pack" DIST_PATH="/$v" TARBALL=p.tgz ARCHIVE=site.tgz RUNNER_TEMP="$T/runner"); then
  fail "absolute dist_path must stop"
fi
grep -qF "::error::dist_path must stay inside working_directory (got '/${enc}')." "$T/out" \
  || fail "absolute dist_path message"
if (cd "$T/pkg" && step "Pack" DIST_PATH="$v" TARBALL=p.tgz ARCHIVE=site.tgz RUNNER_TEMP="$T/runner"); then
  fail "missing dist_path must stop"
fi
grep -qF "::error::${enc} does not exist after pnpm run build." "$T/out" \
  || fail "missing dist_path message"
(cd "$T/pkg" && step "Pack" DIST_PATH=dist TARBALL=pkg-1.0.0.tgz ARCHIVE=site.tgz RUNNER_TEMP="$T/runner") \
  || fail "pack"
test -f "$T/runner/assets-publish/pkg-1.0.0.tgz" || fail "packed tarball"
test -f "$T/runner/assets-publish/site.tgz" || fail "catalog archive"
test -f "$T/runner/assets-publish/site.tgz.sha256" || fail "archive checksum"

: > "$T/node-args"
step "Verify the artifact" ARTIFACT_DIR="$T/runner/assets-publish" NAME=pkg VERSION=1.0.0 \
  TARBALL=pkg-1.0.0.tgz ARCHIVE=site.tgz || fail "verify"
grep -q 'scripts/assets-publish.mjs verify' "$T/node-args" || fail "verify must run assets-publish.mjs verify"

step "Job summary" NAME=pkg VERSION=1.0.0 WORKFLOW_REF=o/r/.github/workflows/x.yml@refs/heads/main \
  GITHUB_WORKSPACE="$T/ws" || fail "summary"
diff "$T/summary" - <<MD || fail "summary text"
written earlier
## assets-build

- Workflow ref: \`o/r/.github/workflows/x.yml@refs/heads/main\`
- Built commit: \`${built}\`
- Package: \`pkg@1.0.0\`
MD
if step "Job summary" NAME=pkg VERSION=1.0.0 WORKFLOW_REF=o/r/.github/workflows/x.yml@refs/heads/main \
  GITHUB_WORKSPACE="$T/ws" GITHUB_STEP_SUMMARY=; then fail "summary without a file must stop"; fi
[ "$(cat "$T/out")" = "::error::GITHUB_STEP_SUMMARY is not set." ] || fail "message without a summary file"
echo "assets-build: every step calls its script, with the same checks, messages and summary"
