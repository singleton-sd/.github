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
