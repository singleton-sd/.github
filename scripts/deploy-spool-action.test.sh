#!/usr/bin/env bash
# shellcheck disable=SC2016 # Markdown code marks, not shell expansions
# Runs the run: lines of actions/deploy-spool as they stand in action.yml,
# with the env: of each step (.github#440 step 3).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ACTION="$ROOT/actions/deploy-spool"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"
printf '%s\n' '#!/bin/sh' 'printf "%s\n" "$@" >"$PY_ARGS"' 'exit 0' >"$T/bin/python3"
chmod +x "$T/bin/python3"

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
    GITHUB_STEP_SUMMARY="$T/summary" PY_ARGS="$T/py-args" "$@" \
    bash --noprofile --norc -eo pipefail "$T/step.sh" > "$T/out" 2>&1
}
fail() { echo "FAIL $1"; cat "$T/out" "$T/summary"; exit 1; }

python3 -I - "$ACTION/action.yml" <<'PY'
import re, sys, yaml
steps = yaml.safe_load(open(sys.argv[1]))["runs"]["steps"]
form = re.compile(r'exec bash --noprofile --norc "\$\{GITHUB_ACTION_PATH\}/\.\./\.\./scripts/[a-z-]+\.sh"')
bad = [s["name"] for s in steps if "run" in s and not form.fullmatch(s["run"])]
if bad:
    sys.exit(f"FAIL not one call of a script: {bad}")
order = [re.search(r"scripts/([a-z-]+)\.sh", s["run"]).group(1) for s in steps]
if order != ["deploy-spool"]:
    sys.exit(f"FAIL steps are {order}")
CACHE = {"NODE_DISABLE_COMPILE_CACHE": "1", "DISABLE_V8_COMPILE_CACHE": "1"}
rest = [
    {
        "id": "spool",
        "shell": "bash",
        "env": {
            "APP": "${{ inputs.app }}",
            "DIGEST": "${{ inputs.digest }}",
            "SERVICES": "${{ inputs.services }}",
            "KIND": "${{ inputs.kind }}",
            "SPOOL_DIR": "${{ inputs.spool_dir }}",
            "STATUS_DIR": "${{ inputs.status_dir }}",
            "TIMEOUT_SECONDS": "${{ inputs.timeout_seconds }}",
            "DRY_RUN": "${{ inputs.dry_run }}",
            "ACTION_REF": "${{ github.action_ref }}",
            "WORKFLOW_REF": "${{ github.workflow_ref }}",
            "HEAD_SHA": "${{ github.sha }}",
        },
    }
]
for step, expected in zip(steps, rest):
    got = {k: v for k, v in step.items() if k not in ("name", "run", "uses")}
    want_rest = {**expected, "env": {**CACHE, **expected["env"]}}
    if got != want_rest:
        sys.exit(f"FAIL {step['name']}: {got}")
PY

N="Send the spool request and wait"
facts=(
  TIMEOUT_SECONDS=900
  WORKFLOW_REF=o/r/.github/workflows/x.yml@refs/heads/main
  HEAD_SHA=abc
)
if step "$N" "${facts[@]}" TIMEOUT_SECONDS=abc; then fail "timeout must be digits"; fi
grep -q 'timeout_seconds must be a whole number of seconds' "$T/out" || fail "timeout message"
[ ! -e "$T/py-args" ] || fail "timeout must not exec python"

step "$N" "${facts[@]}" || fail "exec python"
grep -q -- '-I' "$T/py-args" || fail "python -I"
grep -q 'scripts/deploy-spool.py' "$T/py-args" || fail "python script path"
diff "$T/summary" - <<'MD' || fail "caller summary line"
written earlier
- Caller workflow ref: `o/r/.github/workflows/x.yml@refs/heads/main` at `abc`
MD
if step "$N" "${facts[@]}" GITHUB_STEP_SUMMARY=; then fail "summary without a file must stop"; fi
echo "deploy-spool: every step calls its script, with the same checks, messages and summary"
