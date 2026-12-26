#!/usr/bin/env bash
# Tests for check-release-app-token-policy.sh (.github#110).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/check-release-app-token-policy.sh"
WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT
OUT="$WORKDIR/out.txt"

bash "$SCRIPT" "$ROOT" >"$OUT" 2>&1 || {
  echo "FAIL this repository's workflows"
  cat "$OUT"
  exit 1
}
echo "OK this repository's workflows pass"

tree_with() {
  local dir="$WORKDIR/$1"
  mkdir -p "$dir/.github/workflows"
  cat >"$dir/.github/workflows/$2"
  printf '%s' "$dir"
}

expect_fail() {
  local tree="$1" needle="$2" label="$3"
  if bash "$SCRIPT" "$tree" >"$OUT" 2>&1; then
    echo "FAIL ${label}: expected policy failure"
    cat "$OUT"
    exit 1
  fi
  grep -q -- "$needle" "$OUT" || {
    echo "FAIL ${label}: expected '$needle'"
    cat "$OUT"
    exit 1
  }
  echo "OK ${label}"
}

TREE="$(tree_with direct release-version.yml <<'EOF'
jobs:
  push:
    permissions:
      id-token: write
    steps:
      - uses: actions/create-github-app-token@f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc
        with:
          private-key: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}
EOF
)"
expect_fail "$TREE" "not actions/create-github-app-token" "direct create-github-app-token is refused"

TREE="$(tree_with envkey lib-publish.yml <<'EOF'
jobs:
  tag:
    permissions:
      id-token: write
    steps:
      - name: check
        env:
          KEY: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}
        run: test -n "$KEY"
      - uses: ./.github-workflows-src/actions/release-app-token
        with:
          app-id: "1"
EOF
)"
expect_fail "$TREE" "in env" "the key in a step env is refused"

TREE="$(tree_with noid lib-publish.yml <<'EOF'
jobs:
  tag:
    permissions:
      contents: read
    steps:
      - uses: ./.github-workflows-src/actions/release-app-token
        with:
          app-id: "1"
          private-key: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}
EOF
)"
expect_fail "$TREE" "does not request id-token" "token job without id-token is refused"

TREE="$(tree_with extraid release-version.yml <<'EOF'
jobs:
  plan:
    permissions:
      contents: read
      id-token: write
    steps:
      - run: npm ci
EOF
)"
expect_fail "$TREE" "keep id-token in the token job only" "id-token on a non-token release job is refused"

TREE="$(tree_with sbcaller lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          persist-credentials: false
EOF
)"
expect_fail "$TREE" "checks out this repository only" "Cloudflare deploy job with a caller checkout is refused"

TREE="$(tree_with sbpnpm lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - run: pnpm install
EOF
)"
expect_fail "$TREE" "allows a run: step only" "Cloudflare deploy job running pnpm is refused"

TREE="$(tree_with sbnpm lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - run: npm install some-tool
EOF
)"
expect_fail "$TREE" "allows a run: step only" "Cloudflare deploy job running npm install is refused"

TREE="$(tree_with sbnpx lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - run: npx wrangler pages deploy .
EOF
)"
expect_fail "$TREE" "allows a run: step only" "Cloudflare deploy job running npx is refused"

TREE="$(tree_with sbuses lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - uses: cloudflare/wrangler-action@0000000000000000000000000000000000000000
EOF
)"
expect_fail "$TREE" "may use only" "Cloudflare deploy job with another action is refused"

TREE="$(tree_with sbnode lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - run: node "$RUNNER_TEMP/storybook/x.js"
EOF
)"
expect_fail "$TREE" "allows a run: step only" "Cloudflare deploy job running an artifact script is refused"

TREE="$(tree_with sbdotdot lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - run: bash .github-workflows-src/../../storybook/deploy.sh
EOF
)"
expect_fail "$TREE" "allows a run: step only" "Cloudflare deploy job: a helper path with .. is refused"

TREE="$(tree_with sbdotdot2 lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - run: node .github-workflows-src/scripts/../../storybook/x.js
EOF
)"
expect_fail "$TREE" "allows a run: step only" "Cloudflare deploy job: a helper path escaping scripts/ is refused"

TREE="$(tree_with sbdirect lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - run: "$RUNNER_TEMP/storybook/run.sh"
EOF
)"
expect_fail "$TREE" "allows a run: step only" "Cloudflare deploy job: running an artifact file directly is refused"

TREE="$(tree_with sbbin lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - run: "${RUNNER_TEMP}/storybook/node_modules/.bin/x"
EOF
)"
expect_fail "$TREE" "allows a run: step only" "Cloudflare deploy job: running an artifact binary is refused"

TREE="$(tree_with sbprefix lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - run: npm ci --ignore-scripts --prefix "$RUNNER_TEMP/storybook"
EOF
)"
expect_fail "$TREE" "allows a run: step only" "Cloudflare deploy job: npm ci into the artifact is refused"

TREE="$(tree_with sbargs lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - run: bash .github-workflows-src/scripts/azure-kv-read.sh; node x.js
EOF
)"
expect_fail "$TREE" "allows a run: step only" "Cloudflare deploy job: a helper call with extra commands is refused"

TREE="$(tree_with sbunknownid lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - id: extra
        run: echo hi
EOF
)"
expect_fail "$TREE" "allows a run: step only" "Cloudflare deploy job: an inline step under an unlisted id is refused"

TREE="$(tree_with sbidpnpm lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - id: install-wrangler
        run: pnpm install
EOF
)"
expect_fail "$TREE" "changed (sha256" "Cloudflare deploy job: a reviewed id running pnpm install is refused"

TREE="$(tree_with sbidprefix lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - id: install-wrangler
        run: npm ci --ignore-scripts --prefix "$RUNNER_TEMP/storybook"
EOF
)"
expect_fail "$TREE" "changed (sha256" "Cloudflare deploy job: a reviewed id installing into the artifact is refused"

TREE="$(tree_with sbiddeploy lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - id: deploy
        run: node "$RUNNER_TEMP/storybook/x.js"
EOF
)"
expect_fail "$TREE" "changed (sha256" "Cloudflare deploy job: a reviewed id running artifact code is refused"

# The real lib-publish.yml with one edit to storybook-deploy (or the
# workflow around it): the whole-job pin refuses each one.
real_with() {
  local dir="$WORKDIR/$1"
  mkdir -p "$dir/.github/workflows"
  python3 -I - "$ROOT/.github/workflows/lib-publish.yml" "$dir/.github/workflows/lib-publish.yml" "$2" <<'PY2'
import sys, yaml
src, dst, edit = sys.argv[1:]
doc = yaml.safe_load(open(src))
job = doc["jobs"]["storybook-deploy"]
steps = {s.get("name"): s for s in job["steps"]}
if edit == "wrangler-env":
    steps["Deploy the Storybook to Cloudflare Pages"]["env"]["WRANGLER"] = "${{ runner.temp }}/storybook/x"
elif edit == "download-path":
    steps["Download the Storybook"]["with"]["path"] = ".github-workflows-src"
elif edit == "working-directory":
    steps["Read the Cloudflare token from Key Vault"]["working-directory"] = "${{ runner.temp }}/storybook"
elif edit == "shell":
    steps["Guard OIDC-only login"]["shell"] = "npx foo {0}"
elif edit == "node-options":
    steps["Check this is the newest release"]["env"]["NODE_OPTIONS"] = "--require ./x.js"
elif edit == "env-expression":
    steps["Guard OIDC-only login"]["env"] = "${{ fromJSON(needs.storybook-build.outputs.env) }}"
elif edit == "container":
    job["container"] = "${{ inputs.image }}"
elif edit == "job-defaults":
    job["defaults"] = {"run": {"working-directory": "/tmp"}}
elif edit == "workflow-env":
    doc["env"] = {"BASH_ENV": "/tmp/x"}
elif edit == "workflow-defaults":
    doc["defaults"] = {"run": {"working-directory": "/tmp"}}
elif edit != "none":
    sys.exit(f"unknown edit {edit}")
yaml.safe_dump(doc, open(dst, "w"), sort_keys=False)
PY2
  printf '%s' "$dir"
}

bash "$SCRIPT" "$(real_with sb-none none)" >"$OUT" 2>&1 || {
  echo "FAIL the unedited lib-publish.yml copy"
  cat "$OUT"
  exit 1
}
echo "OK the unedited lib-publish.yml (round-tripped) matches the pin"
for edit in wrangler-env download-path working-directory shell node-options env-expression container job-defaults; do
  expect_fail "$(real_with "sb-$edit" "$edit")" "changed (sha256" "Cloudflare deploy job: $edit is refused by the whole-job pin"
done
for edit in workflow-env workflow-defaults; do
  expect_fail "$(real_with "sb-$edit" "$edit")" "would reach the Cloudflare deploy job" "Cloudflare deploy job: $edit is refused"
done

TREE="$(tree_with writeall lib-publish.yml <<'EOF'
jobs:
  extra:
    permissions: write-all
    steps:
      - run: pnpm install
EOF
)"
expect_fail "$TREE" "keep id-token in the token job only" "permissions: write-all on a non-token release job is refused"

TREE="$(tree_with inherit lib-publish.yml <<'EOF'
permissions: write-all
jobs:
  extra:
    steps:
      - run: pnpm install
EOF
)"
expect_fail "$TREE" "keep id-token in the token job only" "id-token inherited from workflow-level permissions is refused"

TREE="$(tree_with noperms lib-publish.yml <<'EOF'
jobs:
  extra:
    steps:
      - run: pnpm install
EOF
)"
expect_fail "$TREE" "set top-level permissions" "a release workflow without top-level permissions is refused"

TREE="$(tree_with nullperms lib-publish.yml <<'EOF'
permissions:
jobs:
  extra:
    steps:
      - run: pnpm install
EOF
)"
expect_fail "$TREE" "set top-level permissions" "a release workflow with empty top-level permissions is refused"

TREE="$(tree_with sbref lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          repository: ${{ job.workflow_repository }}
          ref: ${{ github.head_ref }}
EOF
)"
expect_fail "$TREE" "checks out this repository only" "Cloudflare deploy job checking out another ref is refused"

TREE="$(tree_with sbmint lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - uses: ./.github-workflows-src/actions/release-app-token
        with:
          app-id: "1"
EOF
)"
expect_fail "$TREE" "must not mint the App token" "Cloudflare deploy job minting the App token is refused"

TREE="$(tree_with sbbuild lib-publish.yml <<'EOF'
jobs:
  storybook-build:
    permissions:
      id-token: write
    steps:
      - run: pnpm run build-storybook
EOF
)"
expect_fail "$TREE" "keep id-token in the token job only" "id-token on the Storybook build job is refused"


TREE="$(tree_with ok release-version.yml <<'EOF'
permissions: {}
jobs:
  push:
    permissions:
      contents: read
      id-token: write
    steps:
      - name: Lock nested pin actions/create-github-app-token
        if: ${{ github.run_attempt == 0 }}
        uses: actions/create-github-app-token@f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc
      - uses: ./.github-workflows-src/actions/release-app-token
        with:
          private-key: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}
EOF
)"
bash "$SCRIPT" "$TREE" >"$OUT" 2>&1 || {
  echo "FAIL fallback key into release-app-token"
  cat "$OUT"
  exit 1
}
echo "OK the fallback key into release-app-token and never-run nested pins pass"

# .github#275: the action reads its settings itself; no caller passes them.
# shellcheck disable=SC2016 # literal workflow expressions
for line in 'app-id: ${{ vars.RELEASE_APP_ID || secrets.RELEASE_APP_ID }}' \
  'key-vault-name: ${{ vars.AZURE_RELEASE_KEY_VAULT_NAME }}' \
  'azure-subscription-id: s'; do
  TREE="$(tree_with "retired-${line%%:*}" release-version.yml <<EOF
permissions: {}
jobs:
  push:
    permissions:
      id-token: write
    steps:
      - uses: ./.github-workflows-src/actions/release-app-token
        with:
          ${line}
EOF
)"
  expect_fail "$TREE" "${line%%:*} input is retired" "release-app-token ${line%%:*} input is refused"
done
for var in AZURE_RELEASE_CLIENT_ID AZURE_TENANT_ID; do
  TREE="$(tree_with "retired-${var}" assets-publish.yml <<EOF
jobs:
  pages:
    permissions:
      id-token: write
    steps:
      - uses: ./.github-workflows-src/actions/release-app-token
        with:
          azure-tenant-id: \${{ vars.${var} }}
EOF
)"
  expect_fail "$TREE" "passes a retired release variable" "vars.${var} into release-app-token is refused"
done
