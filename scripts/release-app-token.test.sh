#!/usr/bin/env bash
# shellcheck disable=SC2016 # Markdown code marks, not shell expansions
# Runs the run: lines of actions/release-app-token as they stand in action.yml,
# with the env: of each step (.github#440 step 3).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ACTION="$ROOT/actions/release-app-token"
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
order = [re.search(r"scripts/([a-z-]+)\.sh", s["run"]).group(1) if "run" in s else s["uses"].split("@")[0] for s in steps]
want = [
    "release-app-token-repo",
    "release-app-token-source",
    "azure-oidc-guard",
    "azure/login",
    "release-app-config-read",
    "azure-kv-read",
    "release-app-token-logout",
    "actions/create-github-app-token",
    "release-app-token-summary",
]
if order != want:
    sys.exit(f"FAIL steps are {order}")
CACHE = {"NODE_DISABLE_COMPILE_CACHE": "1", "DISABLE_V8_COMPILE_CACHE": "1"}
OIDC = "${{ steps.source.outputs.source == 'oidc' }}"
rest = [
    {"id": "repo", "shell": "bash", "env": {"REPOSITORIES_IN": "${{ inputs.repositories }}"}},
    {
        "id": "source",
        "shell": "bash",
        "env": {
            "APP_ID": "${{ inputs.app-id }}",
            "AZURE_CLIENT_ID_IN": "${{ inputs.azure-client-id }}",
            "AZURE_TENANT_ID_IN": "${{ inputs.azure-tenant-id }}",
            "KEY_VAULT_NAME_IN": "${{ inputs.key-vault-name }}",
            "HAS_PRIVATE_KEY": "${{ inputs.private-key != '' }}",
        },
    },
    {"shell": "bash", "env": {}, "if": OIDC},
    {
        "if": OIDC,
        "env": {},
        "with": {
            "client-id": "${{ steps.source.outputs.client_id }}",
            "tenant-id": "${{ steps.source.outputs.tenant_id }}",
            "allow-no-subscriptions": True,
        },
    },
    {"id": "appconfig", "shell": "bash", "env": {}, "if": OIDC},
    {
        "id": "kv",
        "shell": "bash",
        "env": {
            "KEY_VAULT_NAME": "${{ steps.appconfig.outputs.key_vault_name }}",
            "AZURE_OIDC_SECRETS": "RELEASE_APP_PRIVATE_KEY=${{ inputs.key-vault-secret-name }}",
            "AZURE_KV_WRITE_TO": "output",
        },
        "if": OIDC,
    },
    {"shell": "bash", "env": {}, "if": "${{ always() && steps.source.outputs.source == 'oidc' }}"},
    {
        "id": "app-token",
        "env": {},
        "with": {
            "app-id": "${{ steps.source.outputs.source == 'oidc' && steps.appconfig.outputs.app_id || inputs.app-id }}",
            "private-key": "${{ steps.source.outputs.source == 'oidc' && steps.kv.outputs.RELEASE_APP_PRIVATE_KEY || inputs.private-key }}",
            "owner": "${{ github.repository_owner }}",
            "repositories": "${{ steps.repo.outputs.name }}",
            "permission-contents": "write",
        },
    },
    {
        "shell": "bash",
        "env": {
            "KEY_SOURCE": "${{ steps.source.outputs.source }}",
            "CONFIG_READ": "${{ steps.appconfig.outcome }}",
            "MINTED": "${{ steps.app-token.outputs.token != '' }}",
            "TOKEN_REPO": "${{ steps.repo.outputs.name }}",
            "WORKFLOW_REF": "${{ github.workflow_ref }}",
            "HEAD_SHA": "${{ github.sha }}",
        },
        "if": "${{ always() && steps.source.outputs.source != '' }}",
    },
]
for step, expected in zip(steps, rest):
    got = {k: v for k, v in step.items() if k not in ("name", "run", "uses")}
    want_rest = {**expected, "env": {**CACHE, **expected["env"]}}
    if got != want_rest:
        sys.exit(f"FAIL {step['name']}: {got}")
PY

G="Guard OIDC-only login"
step "$G" ACTIONS_ID_TOKEN_REQUEST_URL=https://example.com || fail "guard with an id-token"
if step "$G"; then fail "guard without an id-token must stop"; fi
if step "$G" ACTIONS_ID_TOKEN_REQUEST_URL=https://example.com AZURE_CLIENT_SECRET=never-print-this; then fail "guard with a client secret must stop"; fi
if grep -q never-print-this "$T/out"; then echo "FAIL the guard prints the secret"; exit 1; fi

L="Log out of Azure"
step "$L" || fail "logout"
[ "$(cat "$T/out")" = "Logged out of Azure." ] || fail "logout message"

W="Write job summary"
facts=(
  KEY_SOURCE=oidc
  CONFIG_READ=success
  MINTED=true
  TOKEN_REPO=acme/widget
  WORKFLOW_REF=o/r/.github/workflows/x.yml@refs/heads/main
  HEAD_SHA=abc
)
step "$W" "${facts[@]}" || fail "summary oidc"
diff "$T/summary" - <<'MD' || fail "summary oidc text"
written earlier
## singleton-release App token

- key source: `oidc`
- config source: `app-config` (platform:GHA_RELEASE_APP_ID, platform:GHA_RELEASE_KEY_VAULT_NAME), read: `success`
- token minted: `true`
- repository: `acme/widget`
- workflow_ref: `o/r/.github/workflows/x.yml@refs/heads/main`
- sha: `abc`

MD
step "$W" KEY_SOURCE=repo-secret CONFIG_READ= MINTED=false TOKEN_REPO=acme/widget WORKFLOW_REF=o/r/.github/workflows/x.yml@refs/heads/main HEAD_SHA=abc || fail "summary repo-secret"
if grep -q app-config "$T/summary"; then fail "repo-secret summary names app-config"; fi
if step "$W" KEY_SOURCE=oidc CONFIG_READ=success MINTED=true TOKEN_REPO=acme/widget WORKFLOW_REF=o/r/.github/workflows/x.yml@refs/heads/main; then fail "summary without HEAD_SHA must stop"; fi
if step "$W" "${facts[@]}" GITHUB_STEP_SUMMARY=; then fail "summary without a file must stop"; fi
[ "$(cat "$T/out")" = "::error::GITHUB_STEP_SUMMARY is not set." ] || fail "message without a summary file"
echo "release-app-token: every step calls its script, with the same checks, messages and summary"
