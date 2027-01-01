#!/usr/bin/env bash
# shellcheck disable=SC2016 # Markdown code marks, not shell expansions
# Runs the run: lines of actions/app-config-read as they stand in action.yml,
# with the env: of each step (.github#440 step 3).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ACTION="$ROOT/actions/app-config-read"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
# ubuntu-latest ships az. HOME is this temp dir; a real az writes caches
# there and the logout trap then races (`Directory not empty`). Logout
# with a stub az is pages-build-site-meta.test.sh.
mkdir -p "$T/bin"
printf '%s\n' '#!/bin/sh' 'exit 1' >"$T/bin/az"
chmod +x "$T/bin/az"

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
  env -i PATH="$T/bin:$PATH" HOME="$T" GITHUB_ACTION_PATH="$ACTION" GITHUB_STEP_SUMMARY="$T/summary" "$@" \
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
order = [re.search(r"scripts/([a-z-]+)\.sh", s["run"]).group(1) if "run" in s else s["uses"].split("@")[0] for s in steps]
want = [
    "app-config-read-prefixes",
    "app-config-read-store",
    "azure-oidc-guard",
    "azure/login",
    "app-config-read-keys",
    "app-config-read-logout",
    "app-config-read-count",
    "app-config-read-summary",
]
if order != want:
    sys.exit(f"FAIL steps are {order}")
CACHE = {"NODE_DISABLE_COMPILE_CACHE": "1", "DISABLE_V8_COMPILE_CACHE": "1"}
LOGIN = "${{ inputs.login == 'true' }}"
FOLDER = "${{ runner.temp }}/app-config-read-azure"
rest = [
    {"shell": "bash", "env": {"KEY_PREFIXES": "${{ inputs.key_prefixes }}"}},
    {"shell": "bash", "env": {"STORE_ENDPOINT": "${{ inputs.endpoint }}", "APP_PREFIX": "${{ inputs.app_prefix }}"}},
    {"shell": "bash", "env": {}, "if": LOGIN},
    {
        "if": LOGIN,
        "env": {"AZURE_CONFIG_DIR": FOLDER},
        "with": {
            "client-id": "${{ inputs.client_id }}",
            "tenant-id": "${{ inputs.tenant_id }}",
            "subscription-id": "${{ inputs.subscription_id }}",
        },
    },
    {
        "id": "apply",
        "shell": "bash",
        "env": {
            "APP_CONFIG_ENDPOINT": "${{ inputs.endpoint }}",
            "APP_CONFIG_LABEL_INPUT": "${{ inputs.label }}",
            "APP_CONFIG_REPO_NAME": "${{ github.event.repository.name }}",
            "APP_CONFIG_KEY_PREFIXES": "${{ inputs.key_prefixes }}",
            "APP_CONFIG_APP_PREFIX_INPUT": "${{ inputs.app_prefix }}",
            "APP_CONFIG_SNAPSHOT_INPUT": "${{ inputs.snapshot }}",
            "SESSION_DIR": "${{ inputs.login == 'true' && format('{0}/app-config-read-azure', runner.temp) || '' }}",
        },
    },
    {"shell": "bash", "env": {"AZURE_CONFIG_DIR": FOLDER}, "if": "${{ always() && inputs.login == 'true' }}"},
    {
        "shell": "bash",
        "env": {
            "STORE_ENDPOINT": "${{ inputs.endpoint }}",
            "APPLIED": "${{ inputs.endpoint == 'https://ssd-global-appcs-runtime-prod-ae.azconfig.io' && steps.apply.outputs.applied || '' }}",
        },
    },
    {
        "shell": "bash",
        "env": {
            "WORKFLOW_REF": "${{ github.workflow_ref }}",
            "HEAD_SHA": "${{ github.sha }}",
            "ACTION_REF": "${{ github.action_ref }}",
            "ACTION_PATH": "${{ github.action_path }}",
            "COUNT": "${{ steps.apply.outputs.count }}",
        },
    },
]
for step, expected in zip(steps, rest):
    got = {k: v for k, v in step.items() if k not in ("name", "run", "uses")}
    want_rest = {**expected, "env": {**CACHE, **expected["env"]}}
    if got != want_rest:
        sys.exit(f"FAIL {step['name']}: {got}")
PY

P="Check key prefixes"
step "$P" KEY_PREFIXES=PUBLIC_,GHA_ || fail "prefixes default-like"
[ "$(cat "$T/out")" = "OK key_prefixes" ] || fail "prefixes message"

S="Check App Configuration store"
step "$S" STORE_ENDPOINT=https://ssd-global-appcs-build-prod-ae.azconfig.io APP_PREFIX= || fail "build store"
[ "$(cat "$T/out")" = "OK endpoint" ] || fail "store message"

G="Guard OIDC-only login"
step "$G" ACTIONS_ID_TOKEN_REQUEST_URL=https://example.com || fail "guard with an id-token"
if step "$G"; then fail "guard without an id-token must stop"; fi

L="Log out of Azure"
mkdir -p "$T/azcfg"
step "$L" AZURE_CONFIG_DIR="$T/azcfg" || fail "logout"
[ "$(cat "$T/out")" = "OK Azure CLI signed out" ] || fail "logout message"
[ ! -e "$T/azcfg" ] || fail "logout left the session folder"

W="Write job summary"
facts=(
  WORKFLOW_REF=o/r/.github/workflows/x.yml@refs/heads/main
  HEAD_SHA=abc
  ACTION_REF=v1
  ACTION_PATH=/a
  COUNT=3
)
step "$W" "${facts[@]}" || fail "summary"
diff "$T/summary" - <<'MD' || fail "summary text"
written earlier
- keys applied: `3`
- action_ref: `v1`
- action_path: `/a`
- workflow_ref: `o/r/.github/workflows/x.yml@refs/heads/main`
- sha: `abc`

MD
if step "$W" "${facts[@]}" GITHUB_STEP_SUMMARY=; then fail "summary without a file must stop"; fi
[ "$(cat "$T/out")" = "::error::GITHUB_STEP_SUMMARY is not set." ] || fail "message without a summary file"
echo "app-config-read: every step calls its script, with the same checks, messages and summary"
