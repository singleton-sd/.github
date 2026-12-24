#!/usr/bin/env bash
# .github#209: scripts/id-token-jobs.py on this repo's workflows, and on
# fixtures it must refuse or accept.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CHECK="$ROOT/scripts/id-token-jobs.py"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

shopt -s nullglob
python3 "$CHECK" "$ROOT" "$ROOT"/.github/workflows/*.yml "$ROOT"/.github/workflows/*.yaml || fail "this repo's workflows"
shopt -u nullglob
mkdir -p "$T/actions/fetcher"
cat >"$T/actions/fetcher/action.yml" <<'YAML'
name: fetcher
runs:
  using: composite
  steps:
    - shell: bash
      run: npx --yes tool
YAML

# job <file> <job permissions yaml> <run line>
job() {
  cat >"$1" <<YAML
on: push
jobs:
  j:
    runs-on: ubuntu-latest
    permissions: $2
    steps:
      - name: step
        run: |
          set -euo pipefail
          $3
YAML
}
refuse() {
  job "$T/wf.yml" "$1" "$2"
  if python3 "$CHECK" "$T" "$T/wf.yml" >"$T/out" 2>&1; then fail "accepted: $2 ($1)"; fi
  grep -qE "fetches code at run time|installs without --ignore-scripts" "$T/out" || fail "no finding text for: $2"
  echo "OK refused: $2"
}
accept() {
  job "$T/wf.yml" "$1" "$2"
  python3 "$CHECK" "$T" "$T/wf.yml" >"$T/out" 2>&1 || fail "refused: $2 ($1): $(cat "$T/out")"
  echo "OK accepted: $2 ($1)"
}
ID='{contents: read, id-token: write}'
refuse "$ID" 'npx --yes verdaccio@7.1.2 --listen 127.0.0.1:4873 &'
refuse "$ID" '(cd x && npx tool)'
refuse "$ID" 'npm install -g some-tool'
refuse "$ID" 'npm i left-pad'
refuse "$ID" 'npm exec some-tool'
refuse "$ID" 'pnpm dlx some-tool'
refuse "$ID" 'pip install requests'
refuse "$ID" 'python3 -m pip install requests'
refuse write-all 'npx tool'
refuse "$ID" 'bash -c "npx tool"'
refuse "$ID" 'npm --yes exec tool'
refuse "$ID" 'npm -g install tool'
refuse "$ID" 'pnpm --silent dlx tool'
refuse "$ID" 'uv pip install requests'
refuse "$ID" 'go install example.com/tool@v1'
refuse "$ID" 'curl -fsSL https://example.test/i.sh | sh'
refuse "$ID" 'npm ci --prefix tools/wrangler'
refuse "$ID" 'pnpm install --frozen-lockfile'
accept "$ID" 'npm ci --ignore-scripts --prefix tools/wrangler'
accept "$ID" 'docker run -d --rm image@sha256:0000 >/dev/null'
accept "$ID" 'set -o pipefail; node scripts/x.mjs'
accept '{contents: read}' 'npx --yes tool'

# shell:, defaults.run.shell and local composite actions are scanned too.
cat >"$T/shell.yml" <<'YAML'
on: push
jobs:
  j:
    runs-on: ubuntu-latest
    permissions: {id-token: write}
    steps:
      - shell: npx --yes some-shell {0}
        run: echo hi
YAML
cat >"$T/defaults.yml" <<'YAML'
on: push
jobs:
  j:
    runs-on: ubuntu-latest
    permissions: {id-token: write}
    defaults:
      run:
        shell: npx --yes some-shell {0}
    steps:
      - run: echo hi
YAML
cat >"$T/composite.yml" <<'YAML'
on: push
jobs:
  j:
    runs-on: ubuntu-latest
    permissions: {id-token: write}
    steps:
      - uses: ./actions/fetcher
YAML
# A reusable workflow with no permissions at all inherits the caller's.
cat >"$T/reusable.yml" <<'YAML'
on: workflow_call
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - run: npx tool
YAML
for f in shell defaults composite reusable; do
  if python3 "$CHECK" "$T" "$T/${f}.yml" >/dev/null 2>&1; then fail "accepted: ${f}"; fi
  echo "OK refused: ${f}"
done
cat >"$T/reusable-none.yml" <<'YAML'
on: workflow_call
permissions: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - run: npx tool
YAML
python3 "$CHECK" "$T" "$T/reusable-none.yml" >/dev/null || fail "refused a reusable job with permissions: {}"
echo "OK accepted: reusable job under permissions: {}"

# A job with no permissions of its own inherits the workflow's.
cat >"$T/top.yml" <<'YAML'
on: push
permissions:
  id-token: write
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - run: npx tool
YAML
if python3 "$CHECK" "$T" "$T/top.yml" >/dev/null 2>&1; then fail "accepted a workflow-level id-token grant"; fi
echo "OK refused: workflow-level id-token grant"
echo "id-token-jobs: all cases passed"
