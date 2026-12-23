#!/usr/bin/env bash
# Tests for scripts/docs-only-changes.sh (.github#142): each case builds a
# base commit, a pull request commit and their merge (as GitHub does for a
# pull_request run), clones the merge with depth 2 and checks the result.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/docs-only-changes.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
G=(git -c user.name=t -c user.email=t@example.test -c init.defaultBranch=main -c commit.gpgsign=false)

n=0
# case <label> <want true|false> <pr-change commands...>
# The base has README.md, docs/guide.md, src/app.ts, docs.ts and
# .changeset/a.md. The commands run in the work tree on the PR branch.
case_() {
  local label="$1" want="$2"
  shift 2
  n=$((n + 1))
  local repo="$TMP/r$n" clone="$TMP/c$n"
  mkdir -p "$repo"
  (
    cd "$repo"
    "${G[@]}" init -q
    mkdir -p docs src .changeset
    echo base > README.md
    echo base > docs/guide.md
    echo base > src/app.ts
    echo base > docs.ts
    echo base > .changeset/a.md
    "${G[@]}" add -A && "${G[@]}" commit -qm base
    "${G[@]}" checkout -qb pr
    for cmd in "$@"; do eval "$cmd"; done
    "${G[@]}" add -A
    "${G[@]}" commit -qm pr --allow-empty
    "${G[@]}" checkout -q main
    # Move main on, so the merge's first parent is not the PR's base.
    mkdir -p lib && echo more > lib/other.ts
    "${G[@]}" add -A && "${G[@]}" commit -qm "main moves on"
    "${G[@]}" -c merge.directoryRenames=false merge -q --no-ff pr -m merge
  )
  git clone -q --depth 2 "file://$repo" "$clone"
  local outf="$TMP/out$n" sum="$TMP/sum$n"
  : > "$outf"
  : > "$sum"
  GITHUB_OUTPUT="$outf" GITHUB_STEP_SUMMARY="$sum" bash "$SCRIPT" "$clone" > "$TMP/log$n" 2>&1 || {
    echo "FAIL $label: the script exited non-zero"; cat "$TMP/log$n"; exit 1
  }
  if [ "$(cat "$outf")" != "docs_only=$want" ]; then
    echo "FAIL $label: want docs_only=$want, got: $(cat "$outf")"; cat "$TMP/log$n" "$sum"; exit 1
  fi
  echo "OK $label -> $want"
}

case_ "edit a root .md" true 'echo x >> README.md'
case_ "edit and add under docs/" true 'echo x >> docs/guide.md' 'mkdir -p docs/img && echo x > docs/img/a.png'
case_ "nested .md in any folder, upper case" true 'mkdir -p pkg/a && echo x > pkg/a/NOTES.MD'
case_ "delete a .md" true 'rm README.md'
case_ "rename a .md into docs/" true 'git mv README.md docs/README.md'
case_ "edit code" false 'echo x >> src/app.ts'
case_ "docs and code together" false 'echo x >> README.md' 'echo x >> src/app.ts'
case_ "delete code" false 'rm src/app.ts'
case_ "rename code into docs/ (old path is code)" false 'git mv src/app.ts docs/app.ts'
case_ "rename code to .md (old path is code)" false 'git mv src/app.ts src/app.md'
case_ "rename .md to code (new path is code)" false 'git mv README.md src/readme.ts'
case_ "file docs.ts next to docs/" false 'echo x >> docs.ts'
case_ "src/docs/ is not root docs/" false 'mkdir -p src/docs && echo x > src/docs/a.ts'
case_ "folder named x.md holding code" false 'mkdir -p x.md && echo x > x.md/run.ts'
case_ ".changeset .md drives releases" false 'echo x > .changeset/b.md'
case_ "nested .changeset .md" false 'mkdir -p packages/lib/.changeset && echo x > packages/lib/.changeset/b.md'
case_ "markdown snapshot is test data" false 'mkdir -p src/__snapshots__ && echo x > src/__snapshots__/a.test.ts.md'
case_ "docs/package.json is not docs" false 'echo "{}" > docs/package.json'
case_ "code under docs/ is not docs" false 'echo x > docs/site.config.ts'
case_ "docs/ images and text" true 'echo x > docs/a.svg' 'echo x > docs/b.txt' 'echo x > docs/C.PNG'
case_ "mode change on a script" false 'chmod +x src/app.ts'
case_ "no changes" false
# shellcheck disable=SC2016 # expanded later by eval, in the repo
case_ "file name with a newline" false 'printf x > "$(printf "src/a\nb.ts")"'
case_ "workflow change" false 'mkdir -p .github/workflows && echo x > .github/workflows/ci.yml'

# Not a merge commit (push or workflow_dispatch): never docs-only.
single="$TMP/single"
mkdir -p "$single"
(cd "$single" && "${G[@]}" init -q && echo x > README.md && "${G[@]}" add -A && "${G[@]}" commit -qm one)
got="$(GITHUB_OUTPUT=/dev/null bash "$SCRIPT" "$single")"
[ "$got" = "docs_only=false" ] || { echo "FAIL single commit: $got"; exit 1; }
echo "OK single root commit -> false"

# Not a git checkout at all.
got="$(GITHUB_OUTPUT=/dev/null bash "$SCRIPT" "$TMP/none" 2>/dev/null)"
[ "$got" = "docs_only=false" ] || { echo "FAIL no checkout: $got"; exit 1; }
echo "OK missing checkout -> false"

echo "docs-only-changes: all cases passed"
