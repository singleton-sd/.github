#!/usr/bin/env bash
# Tests for release-app-token-repo.sh and its wiring in
# actions/release-app-token (.github#164).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/release-app-token-repo.sh"
ACTION="$ROOT/actions/release-app-token/action.yml"
WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT
OUT="$WORKDIR/out.txt"
GH_OUT="$WORKDIR/github.output"

# run <want-exit 0|1> <want-name or -> <grep text> VAR=value...
run() {
  local want="$1" want_name="$2" text="$3"
  shift 3
  : >"$GH_OUT"
  set +e
  env -i PATH="$PATH" GITHUB_OUTPUT="$GH_OUT" "$@" bash "$SCRIPT" >"$OUT" 2>&1
  local got=$?
  set -e
  if { [ "$want" = 0 ] && [ "$got" -ne 0 ]; } || { [ "$want" != 0 ] && [ "$got" -eq 0 ]; }; then
    echo "FAIL [$*]: exit ${got}, want ${want}"
    cat "$OUT"
    exit 1
  fi
  if [ "$want_name" != - ]; then
    if [ "$(cat "$GH_OUT")" != "name=${want_name}" ]; then
      echo "FAIL [$*]: want exactly name=${want_name}"
      cat "$GH_OUT"
      exit 1
    fi
  elif [ -s "$GH_OUT" ]; then
    echo "FAIL [$*]: wrote an output on failure"
    cat "$GH_OUT"
    exit 1
  fi
  grep -F -q -- "$text" "$OUT" || {
    echo "FAIL [$*]: output lacks '${text}'"
    cat "$OUT"
    exit 1
  }
}

# No forged workflow command: every output line that starts with :: must be
# the one ::error:: line.
one_error_line() {
  local label="$1" count
  count="$(grep -c '^::' "$OUT" || true)"
  if [ "$count" != 1 ] || ! grep -q '^::error::' "$OUT"; then
    echo "FAIL [$label]: want exactly one ::error:: command line, got:"
    cat "$OUT"
    exit 1
  fi
}

R=GITHUB_REPOSITORY=acme/widget

run 0 widget "Token repository: widget." "$R"
echo "OK empty repositories -> own repository"
run 0 widget "Token repository: widget." "$R" REPOSITORIES_IN=widget
echo "OK repositories equal to own name -> accepted"
run 0 my.repo_x-1 "Token repository: my.repo_x-1." GITHUB_REPOSITORY=acme/my.repo_x-1
echo "OK dots, underscores and dashes in the name"

run 1 - "must be empty or exactly 'widget'" "$R" REPOSITORIES_IN=other
echo "OK another repository fails"
run 1 - "must be empty or exactly 'widget'" "$R" REPOSITORIES_IN=widget,other
echo "OK a comma list fails"
run 1 - "must be empty or exactly 'widget'" "$R" "REPOSITORIES_IN=widget
other"
one_error_line "newline list"
echo "OK a newline list fails with one encoded error line"
run 1 - "must be empty or exactly 'widget'" "$R" REPOSITORIES_IN=acme/widget
echo "OK owner/name fails"
run 1 - "must be empty or exactly 'widget'" "$R" "REPOSITORIES_IN= widget"
echo "OK padded name fails (exact match only)"
run 1 - "must be empty or exactly 'widget'" "$R" REPOSITORIES_IN=Widget
echo "OK a different case fails (exact match only)"
run 1 - "got 'x%0A::warning::forged'" "$R" "REPOSITORIES_IN=x
::warning::forged"
one_error_line "forged command"
echo "OK a value with a newline cannot forge a workflow command"
run 1 - "got '100%25'" "$R" "REPOSITORIES_IN=100%"
echo "OK % is encoded"

run 1 - "Cannot read the repository name" REPOSITORIES_IN=widget
echo "OK unset GITHUB_REPOSITORY fails"
run 1 - "Cannot read the repository name" GITHUB_REPOSITORY=
echo "OK empty GITHUB_REPOSITORY fails"
run 1 - "Cannot read the repository name" GITHUB_REPOSITORY=widget
echo "OK GITHUB_REPOSITORY without an owner fails"
run 1 - "Cannot read the repository name" GITHUB_REPOSITORY=acme/
echo "OK empty name fails"
run 1 - "Cannot read the repository name" GITHUB_REPOSITORY=/widget
echo "OK empty owner fails"
run 1 - "Cannot read the repository name" GITHUB_REPOSITORY=acme/a/b
echo "OK extra path segment fails"
run 1 - "Cannot read the repository name" GITHUB_REPOSITORY=acme/..
echo "OK .. as the name fails"
run 1 - "Cannot read the repository name" "GITHUB_REPOSITORY=acme/a b"
echo "OK whitespace in the name fails"

set +e
env -i PATH="$PATH" GITHUB_REPOSITORY=acme/widget bash "$SCRIPT" >"$OUT" 2>&1
got=$?
set -e
if [ "$got" -eq 0 ] || ! grep -F -q "GITHUB_OUTPUT is not set" "$OUT"; then
  echo "FAIL: missing GITHUB_OUTPUT must fail"
  cat "$OUT"
  exit 1
fi
echo "OK missing GITHUB_OUTPUT fails"

# Wiring: the action resolves the repository first and mints only for it.
python3 - "$ACTION" <<'PY'
import sys
import yaml

with open(sys.argv[1], encoding="utf-8") as f:
    action = yaml.safe_load(f)
steps = action["runs"]["steps"]
ids = [s.get("id") for s in steps]
errors = []
if "repo" not in ids:
    errors.append("no step with id 'repo'")
else:
    repo = steps[ids.index("repo")]
    if "release-app-token-repo.sh" not in repo.get("run", ""):
        errors.append("step 'repo' does not run release-app-token-repo.sh")
    if repo.get("env", {}).get("REPOSITORIES_IN") != "${{ inputs.repositories }}":
        errors.append("step 'repo' does not pass inputs.repositories as REPOSITORIES_IN")
    if "if" in repo:
        errors.append("step 'repo' must always run (no if:)")
    for later in ("source", "kv", "app-token"):
        if later in ids and ids.index(later) < ids.index("repo"):
            errors.append(f"step '{later}' runs before step 'repo'")
mint = [s for s in steps if str(s.get("uses", "")).startswith("actions/create-github-app-token@")]
if len(mint) != 1:
    errors.append(f"want exactly one create-github-app-token step, got {len(mint)}")
else:
    want = "${{ steps.repo.outputs.name }}"
    got = mint[0].get("with", {}).get("repositories")
    if got != want:
        errors.append(f"mint step repositories is {got!r}, want {want!r}")
for s in steps:
    text = yaml.safe_dump(s)
    if "github.event.repository" in text:
        errors.append(f"step {s.get('name')!r} reads github.event.repository")
if errors:
    for e in errors:
        print(f"FAIL action wiring: {e}")
    sys.exit(1)
PY
echo "OK action resolves the repository first and mints only for it"

echo "release-app-token-repo: all cases passed"
