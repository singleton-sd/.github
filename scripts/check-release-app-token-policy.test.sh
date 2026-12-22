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
expect_fail "$TREE" "runs no pnpm" "Cloudflare deploy job running pnpm is refused"

TREE="$(tree_with sbnpm lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - run: npm install some-tool
EOF
)"
expect_fail "$TREE" "runs no pnpm" "Cloudflare deploy job running npm install is refused"

TREE="$(tree_with sbnpx lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      id-token: write
    steps:
      - run: npx wrangler pages deploy .
EOF
)"
expect_fail "$TREE" "runs no pnpm" "Cloudflare deploy job running npx is refused"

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
expect_fail "$TREE" "node/bash only on .github-workflows-src/" "Cloudflare deploy job running an artifact script is refused"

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

TREE="$(tree_with sbok lib-publish.yml <<'EOF'
jobs:
  storybook-deploy:
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          repository: ${{ job.workflow_repository }}
          ref: ${{ job.workflow_sha }}
      - run: npm ci --ignore-scripts --prefix .github-workflows-src/tools/wrangler
      - run: bash .github-workflows-src/scripts/azure-oidc-guard.sh
      - uses: azure/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906
EOF
)"
bash "$SCRIPT" "$TREE" >"$OUT" 2>&1 || {
  echo "FAIL Cloudflare deploy job with the helper checkout only"
  cat "$OUT"
  exit 1
}
echo "OK the Cloudflare deploy job with the helper checkout only passes"

TREE="$(tree_with ok release-version.yml <<'EOF'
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
          app-id: "1"
          private-key: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}
EOF
)"
bash "$SCRIPT" "$TREE" >"$OUT" 2>&1 || {
  echo "FAIL fallback key into release-app-token"
  cat "$OUT"
  exit 1
}
echo "OK the fallback key into release-app-token and never-run nested pins pass"
