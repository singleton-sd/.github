#!/usr/bin/env bash
# shellcheck disable=SC2016 # Markdown code marks, not shell expansions
# Runs the run: lines of actions/azure-oidc-login as they stand in action.yml,
# with the env: of each step (.github#440 step 3).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ACTION="$ROOT/actions/azure-oidc-login"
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
  # A clean environment: what the step does not name must not matter.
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
want = ["azure-oidc-inputs", "azure-oidc-guard", "azure/login", "azure-kv-read", "azure-oidc-summary"]
if order != want:
    sys.exit(f"FAIL steps are {order}")
# The rest of each step, as callers rely on it: a value from the wrong place,
# or a check that is skipped, is not visible in the runs below.
VAULT = {"KEY_VAULT_NAME": "${{ inputs.key-vault-name }}", "AZURE_OIDC_SECRETS": "${{ inputs.secrets }}"}
FACTS = {"WORKFLOW_REF": "${{ github.workflow_ref }}", "HEAD_SHA": "${{ github.sha }}", "RUN_ID": "${{ github.run_id }}"}
IDS = {key: "${{ inputs.%s }}" % key for key in ("client-id", "tenant-id", "subscription-id")}
rest = [
    {"shell": "bash", "env": VAULT},
    {"shell": "bash", "env": {}},
    {"with": IDS, "env": {}},
    {"shell": "bash", "env": VAULT, "if": "${{ inputs.secrets != '' }}"},
    {"shell": "bash", "env": {**VAULT, **FACTS}},
]
for step, expected in zip(steps, rest):
    got = {k: v for k, v in step.items() if k not in ("name", "run", "uses")}
    if got != {**expected, "env": {"NODE_DISABLE_COMPILE_CACHE": "1", "DISABLE_V8_COMPILE_CACHE": "1", **expected["env"]}}:
        sys.exit(f"FAIL {step['name']}: {got}")
PY

BOTH="::error::key-vault-name and secrets must both be set or both be omitted."
IN="Check the Key Vault inputs"
step "$IN" KEY_VAULT_NAME= AZURE_OIDC_SECRETS= || fail "neither input"
step "$IN" KEY_VAULT_NAME=kv AZURE_OIDC_SECRETS=$'A=b\nC=d' || fail "both inputs"
step "$IN" KEY_VAULT_NAME=' ' AZURE_OIDC_SECRETS=$' \n\t' || fail "blank inputs count as empty"
for one in "KEY_VAULT_NAME=kv AZURE_OIDC_SECRETS=" "KEY_VAULT_NAME= AZURE_OIDC_SECRETS=A=b"; do
  read -r a b <<< "$one"
  if step "$IN" "$a" "$b"; then fail "one input alone must stop: $one"; fi
  [ "$(cat "$T/out")" = "$BOTH" ] || fail "message for: $one"
done
if step "$IN" KEY_VAULT_NAME=kv AZURE_OIDC_SECRETS=$' \n'; then fail "a blank list with a vault must stop"; fi

G="Guard OIDC-only login"
step "$G" ACTIONS_ID_TOKEN_REQUEST_URL=https://example.com || fail "guard with an id-token"
if step "$G"; then fail "guard without an id-token must stop"; fi
if step "$G" ACTIONS_ID_TOKEN_REQUEST_URL=https://example.com AZURE_CLIENT_SECRET=never-print-this; then fail "guard with a client secret must stop"; fi
if grep -q never-print-this "$T/out"; then echo "FAIL the guard prints the secret"; exit 1; fi

K="Read Key Vault secrets"
if step "$K" KEY_VAULT_NAME= AZURE_OIDC_SECRETS=A=b; then fail "read without a vault must stop"; fi
grep -q 'KEY_VAULT_NAME is required' "$T/out" || fail "the read step must run azure-kv-read.sh"

W="Write OIDC job summary"
facts=(WORKFLOW_REF=o/r/.github/workflows/x.yml@refs/heads/main HEAD_SHA=abc RUN_ID=7)
step "$W" AZURE_OIDC_SECRETS= "${facts[@]}" || fail "summary"
diff <(sed 's/^- utc: `[0-9TZ:-]*`$/- utc: `T`/' "$T/summary") - <<'MD' || fail "summary without secrets"
written earlier
## Azure OIDC login

No Key Vault secrets were requested.

- workflow_ref: `o/r/.github/workflows/x.yml@refs/heads/main`
- sha: `abc`
- run id: `7`
- utc: `T`

MD
step "$W" AZURE_OIDC_SECRETS=A=b "${facts[@]}" || fail "summary"
if [ "$(sed -n 2p "$T/summary")" != '- workflow_ref: `o/r/.github/workflows/x.yml@refs/heads/main`' ]; then fail "summary with secrets"; fi
if step "$W" AZURE_OIDC_SECRETS= "${facts[@]:0:2}"; then fail "summary without RUN_ID must stop"; fi
if step "$W" AZURE_OIDC_SECRETS= "${facts[@]}" GITHUB_STEP_SUMMARY=; then fail "summary without a file must stop"; fi
[ "$(cat "$T/out")" = "::error::GITHUB_STEP_SUMMARY is not set." ] || fail "message without a summary file"
echo "azure-oidc-login: every step calls its script, with the same checks, messages and summary"
