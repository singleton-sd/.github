#!/usr/bin/env bash
# Opt-in docs-only skip for app-verify.yml and lib-publish.yml (.github#142).
#
# Usage: docs-only-changes.sh <caller checkout>
#
# The checkout is a pull_request run's merge commit (GITHUB_SHA) fetched
# with depth 2. Its first parent is the base branch tip, so
# `git diff HEAD^1 HEAD` is exactly what the pull request changes. Renames
# are off: a renamed file counts as its old path (deleted) and its new path
# (added), so moving code into docs/ is not docs-only. Deleted files count.
#
# docs_only=true only when there is at least one changed path and every
# path is a docs path:
#   - any file whose name ends in .md (any case), except under a
#     .changeset/ (release notes that drive versions) or __snapshots__/
#     (test data) folder at any depth
#   - a file under docs/ at the repository root with a plain-content
#     extension: .md .txt .png .jpg .jpeg .gif .svg .webp .pdf (so
#     docs/package.json, docs/*.ts or a docs-site config is not docs)
# Anything else, an empty diff, a missing parent or any git error prints
# docs_only=false, so the full jobs run. It never fails the job.
set -uo pipefail

DIR="${1:-.}"
out() {
  echo "docs_only=$1"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "docs_only=$1" >> "$GITHUB_OUTPUT"
  fi
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    echo "- **docs-only skip**: $2" >> "$GITHUB_STEP_SUMMARY"
  fi
  exit 0
}

is_docs_path() {
  local path="$1" lower
  lower="$(printf '%s' "$path" | tr '[:upper:]' '[:lower:]')"
  case "$lower" in
    .changeset/* | */.changeset/* | __snapshots__/* | */__snapshots__/*) return 1 ;;
    *.md) return 0 ;;
  esac
  case "$path" in
    docs/?*)
      case "$lower" in
        *.txt | *.png | *.jpg | *.jpeg | *.gif | *.svg | *.webp | *.pdf) return 0 ;;
      esac
      ;;
  esac
  return 1
}

if ! git -C "$DIR" rev-parse --verify --quiet 'HEAD^1' >/dev/null; then
  out false "no base parent in the checkout (not a pull_request merge commit); running the full jobs"
fi
list="$(mktemp)"
trap 'rm -f "$list"' EXIT
if ! git -C "$DIR" -c core.quotepath=off diff --no-renames --name-only -z 'HEAD^1' HEAD > "$list"; then
  out false "git diff failed; running the full jobs"
fi

count=0
while IFS= read -r -d '' path; do
  count=$((count + 1))
  if ! is_docs_path "$path"; then
    # Show the path escaped, so a crafted file name cannot add log lines.
    shown="$(printf '%q' "$path")"
    out false "${shown} is not a docs path; running the full jobs"
  fi
done < "$list"

if [ "$count" -eq 0 ]; then
  out false "no changed files; running the full jobs"
fi
out true "all ${count} changed file(s) are docs; the heavy jobs are skipped and report success"
