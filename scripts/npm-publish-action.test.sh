#!/usr/bin/env bash
# shellcheck disable=SC2016 # Markdown code marks, not shell expansions
# Runs the run: lines of actions/npm-publish as they stand in action.yml,
# with the env: of each step (.github#440 step 3).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ACTION="$ROOT/actions/npm-publish"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT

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
runner = ("GITHUB_", "ACTIONS_", "AZURE_CLIENT_SECRET")
for pair in given:
    key = pair.split("=", 1)[0]
    assert key in step["env"] or key.startswith(runner), f"{name}: no {key} in its env:"
print(step["run"])
PY
)"
  printf '%s\n' "$line" > "$T/step.sh"
  echo "written earlier" > "$T/summary"
  env -i PATH="$PATH" HOME="$T" GITHUB_ACTION_PATH="$ACTION" GITHUB_STEP_SUMMARY="$T/summary" "$@" \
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
order = [re.search(r"scripts/([a-z-]+)\.sh", s["run"]).group(1) for s in steps]
want = ["npm-publish-visibility", "npm-publish-guard", "npm-publish", "npm-publish-summary"]
if order != want:
    sys.exit(f"FAIL steps are {order}")
CACHE = {"NODE_DISABLE_COMPILE_CACHE": "1", "DISABLE_V8_COMPILE_CACHE": "1"}
rest = [
    {
        "shell": "bash",
        "env": {
            "GH_TOKEN": "${{ github.token }}",
            "REPOSITORY": "${{ github.repository }}",
            "DRY_RUN": "${{ inputs.dry_run }}",
        },
    },
    {
        "id": "guard",
        "shell": "bash",
        "env": {
            "WORKING_DIRECTORY": "${{ inputs.working_directory }}",
            "PACKAGE_DIR": "${{ inputs.package_dir }}",
        },
    },
    {
        "id": "publish",
        "shell": "bash",
        "env": {
            "ACCESS": "${{ inputs.access }}",
            "TAG": "${{ inputs.tag }}",
            "DRY_RUN": "${{ inputs.dry_run }}",
            "REGISTRY_CHECK": "${{ inputs.registry_check }}",
            "NAME": "${{ steps.guard.outputs.name }}",
            "VERSION": "${{ steps.guard.outputs.version }}",
            "PACKAGE_DIR_RESOLVED": "${{ steps.guard.outputs.package-dir }}",
        },
    },
    {
        "shell": "bash",
        "env": {
            "PKG_NAME": "${{ steps.guard.outputs.name }}",
            "PKG_VERSION": "${{ steps.publish.outputs.version }}",
            "TARBALL": "${{ steps.publish.outputs.tarball }}",
            "INTEGRITY": "${{ steps.publish.outputs.integrity }}",
            "PUBLISHED": "${{ steps.publish.outputs.published }}",
            "SKIP": "${{ steps.publish.outputs.skip }}",
            "REASON": "${{ steps.publish.outputs.reason }}",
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

W="Write job summary"
facts=(
  PKG_NAME=@acme/demo
  PKG_VERSION=1.0.0
  TARBALL=acme-demo-1.0.0.tgz
  INTEGRITY=sha512-abc
  PUBLISHED=true
  SKIP=false
  REASON=published
  ACTION_REF=v1
  ACTION_PATH=/a
  WORKFLOW_REF=o/r/.github/workflows/x.yml@refs/heads/main
  HEAD_SHA=abc
)
step "$W" "${facts[@]}" || fail "summary published"
diff "$T/summary" - <<'MD' || fail "summary published text"
written earlier
## npm-publish

- package: `@acme/demo`
- version: `1.0.0`
- tarball: `acme-demo-1.0.0.tgz`
- integrity: `sha512-abc`
- published: yes
- reason: `published`
- action_ref: `v1`
- action_path: `/a`
- workflow_ref: `o/r/.github/workflows/x.yml@refs/heads/main`
- sha: `abc`

MD
if grep -q skipped "$T/summary"; then fail "SKIP=false must not print skipped"; fi
step "$W" "${facts[@]}" PUBLISHED=false SKIP=true "REASON=skipped: already published" || fail "summary skipped"
grep -q 'published: no' "$T/summary" || fail "skipped published line"
grep -q 'skipped: already published' "$T/summary" || fail "skipped line"
if grep -q 'reason:' "$T/summary"; then fail "skip case must not also print reason"; fi
step "$W" "${facts[@]}" PUBLISHED=false SKIP=false REASON=dry-run TARBALL= INTEGRITY= ACTION_REF= || fail "summary reason"
grep -q 'tarball: `n/a`' "$T/summary" || fail "empty tarball display"
grep -q 'action_ref: `(empty; local path, see action_path)`' "$T/summary" || fail "empty action_ref"
grep -q 'reason: `dry-run`' "$T/summary" || fail "reason line"
if step "$W" "${facts[@]}" GITHUB_STEP_SUMMARY=; then fail "summary without a file must stop"; fi
[ "$(cat "$T/out")" = "::error::GITHUB_STEP_SUMMARY is not set." ] || fail "message without a summary file"
echo "npm-publish: every step calls its script, with the same checks, messages and summary"
