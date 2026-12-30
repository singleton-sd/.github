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



# autofix.yml's own App token (.github#154): only that job, exactly that step.
af_call() {
  local dir="$WORKDIR/$1"
  mkdir -p "$dir/.github/workflows"
  python3 -I - "$ROOT/.github/workflows/autofix.yml" "$dir/.github/workflows/autofix.yml" "$2" <<'PY3'
import sys, yaml
src, dst, edit = sys.argv[1:]
doc = yaml.safe_load(open(src))
jobs = doc["jobs"]
step = next(s for s in jobs["push"]["steps"] if s.get("id") == "app-token")
if edit == "fix-job":
    jobs["fix"]["steps"].append(step)
elif edit == "permission":
    step["with"]["permission-actions"] = "write"
elif edit == "repositories":
    del step["with"]["repositories"]
elif edit == "if":
    step["if"] = "${{ always() }}"
elif edit == "key":
    step["with"]["private-key"] = "${{ secrets.RELEASE_APP_PRIVATE_KEY }}"
elif edit != "none":
    sys.exit(f"unknown edit {edit}")
yaml.safe_dump(doc, open(dst, "w"), sort_keys=False)
PY3
  printf '%s' "$dir"
}
bash "$SCRIPT" "$(af_call af-none none)" >"$OUT" 2>&1 || {
  echo "FAIL the unedited autofix.yml copy"
  cat "$OUT"
  exit 1
}
echo "OK the unedited autofix.yml (round-tripped) passes"
expect_fail "$(af_call af-fix fix-job)" "not actions/create-github-app-token" "the App token in autofix's fix job is refused"
for edit in permission repositories key if; do
  expect_fail "$(af_call "af-$edit" "$edit")" "must be exactly AUTOFIX_TOKEN_IF and AUTOFIX_TOKEN_WITH" "autofix App token with another $edit is refused"
done

# storybook-deploy (.github#173): exactly a call to pages-deploy-app.yml.
sb_call() {
  local dir="$WORKDIR/$1"
  mkdir -p "$dir/.github/workflows"
  python3 -I - "$ROOT/.github/workflows/lib-publish.yml" "$dir/.github/workflows/lib-publish.yml" "$2" <<'PY2'
import sys, yaml
src, dst, edit = sys.argv[1:]
doc = yaml.safe_load(open(src))
job = doc["jobs"]["storybook-deploy"]
if edit == "other-workflow":
    job["uses"] = "singleton-sd/.github/.github/workflows/pages-deploy.yml@v1"
elif edit == "secrets":
    job["secrets"] = {"x": "${{ secrets.RELEASE_APP_PRIVATE_KEY }}"}
elif edit == "steps":
    del job["uses"]
    job["runs-on"] = "ubuntu-latest"
    job["steps"] = [{"run": "npx wrangler pages deploy x"}]
elif edit == "permissions":
    job["permissions"]["contents"] = "write"
elif edit == "functions":
    job["with"]["functions"] = True
elif edit == "client-id":
    job["with"]["client_id"] = "${{ inputs.storybook_azure_client_id }}"
elif edit == "live":
    job["with"]["dry_run"] = False
elif edit == "runner":
    job["with"]["runs_on"] = "${{ inputs.runs_on }}"
elif edit == "if":
    job["if"] = "${{ !cancelled() && needs.storybook-build.result == 'success' }}"
elif edit == "concurrency":
    job["concurrency"]["group"] = "lib-publish-storybook"
elif edit != "none":
    sys.exit(f"unknown edit {edit}")
yaml.safe_dump(doc, open(dst, "w"), sort_keys=False)
PY2
  printf '%s' "$dir"
}
bash "$SCRIPT" "$(sb_call sb-none none)" >"$OUT" 2>&1 || {
  echo "FAIL the unedited lib-publish.yml copy"
  cat "$OUT"
  exit 1
}
echo "OK the unedited lib-publish.yml (round-tripped) passes"
expect_fail "$(sb_call sb-other other-workflow)" "only to call ./.github/workflows/pages-deploy-app.yml" "Cloudflare deploy job calling another workflow is refused"
expect_fail "$(sb_call sb-secrets secrets)" "may set only" "Cloudflare deploy job passing secrets is refused"
expect_fail "$(sb_call sb-steps steps)" "only to call ./.github/workflows/pages-deploy-app.yml" "Cloudflare deploy job with its own steps is refused"
expect_fail "$(sb_call sb-perms permissions)" "exactly contents: read and id-token: write" "Cloudflare deploy job with wider permissions is refused"
expect_fail "$(sb_call sb-functions functions)" "must be exactly DEPLOY_CALL_WITH" "Cloudflare deploy call turning on functions is refused"
expect_fail "$(sb_call sb-client client-id)" "must be exactly DEPLOY_CALL_WITH" "Cloudflare deploy call without the deploy app default is refused"
expect_fail "$(sb_call sb-runner runner)" "must be exactly DEPLOY_CALL_WITH" "Cloudflare deploy call passing a runner is refused"
expect_fail "$(sb_call sb-if if)" "must be exactly DEPLOY_CALL_NEEDS" "Cloudflare deploy call with a looser if: is refused"
expect_fail "$(sb_call sb-conc concurrency)" "must be exactly DEPLOY_CALL_NEEDS" "Cloudflare deploy call with another concurrency group is refused"
expect_fail "$(sb_call sb-live live)" "must be exactly DEPLOY_CALL_WITH" "Cloudflare deploy call forcing a live deploy is refused"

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
