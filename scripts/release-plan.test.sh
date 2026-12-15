#!/usr/bin/env bash
# Tests scripts/release-plan.sh (the "Plan version" step of self-release.yml)
# with a fake gh on PATH. The fake serves canned JSON per API path and applies
# --jq with the real jq, so the script's own jq filters are exercised too.
# Covers the stale policy end to end: behind skips on workflow_run and fails on
# workflow_dispatch, diverged always fails red, and API failures never plan.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/release-plan.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
REPO="singleton-sd/.github"
SHA="1111111111111111111111111111111111111111"
OLD="0000000000000000000000000000000000000000"
V1="2222222222222222222222222222222222222222"
fails=0

mkdir -p "$TMP/bin"
cat > "$TMP/bin/gh" <<'FAKE'
#!/usr/bin/env bash
# Fake gh: gh api [--paginate] <path> [--jq <filter>]. Responses live in
# $FAKE_GH/<path with / ? & = replaced by _>.json; a missing file fails like a 404.
set -euo pipefail
[ "${1:-}" = api ] || { echo "fake gh: only 'api' is supported" >&2; exit 2; }
shift
path="" filter=""
while [ $# -gt 0 ]; do
  case "$1" in
    --paginate) shift ;;
    --jq) filter="$2"; shift 2 ;;
    -*) echo "fake gh: unsupported flag $1" >&2; exit 2 ;;
    *) path="$1"; shift ;;
  esac
done
echo "$path" >> "$FAKE_GH/calls"
file="$FAKE_GH/$(printf '%s' "$path" | tr '/?&=' '____').json"
if [ ! -f "$file" ]; then
  echo "gh: Not Found (HTTP 404)" >&2
  exit 1
fi
if [ -n "$filter" ]; then
  jq -r "$filter" "$file"
else
  cat "$file"
fi
FAKE
chmod +x "$TMP/bin/gh"

# respond <case dir> <api path> <json>
respond() {
  printf '%s' "$3" > "$1/$(printf '%s' "$2" | tr '/?&=' '____').json"
}

# new_case <name>: a case dir with a target SHA, no PR labels and v1 absent.
new_case() {
  local d="$TMP/$1"
  mkdir -p "$d"
  : > "$d/calls"
  respond "$d" "repos/${REPO}/commits/${SHA}/pulls" '[]'
  echo "$d"
}

tags_json() { # tags_json name:sha ...
  local out="[" sep="" pair
  for pair in "$@"; do
    out="${out}${sep}{\"name\":\"${pair%%:*}\",\"commit\":{\"sha\":\"${pair#*:}\"}}"
    sep=","
  done
  printf '%s]' "$out"
}

# run_case <name> <event> <want exit> <want text> [<output line>...]
run_case() {
  local name="$1" event="$2" want="$3" text="$4" got=0 line
  shift 4
  local d="$TMP/$name"
  : > "$d/github_output"
  (
    cd "$ROOT"
    PATH="$TMP/bin:$PATH" FAKE_GH="$d" EVENT_NAME="$event" REPO="$REPO" SHA="$SHA" \
      GH_TOKEN=fake GITHUB_OUTPUT="$d/github_output" bash "$SCRIPT"
  ) > "$d/log" 2>&1 || got=$?
  if [ "$got" -ne "$want" ]; then
    echo "FAIL $name: exit $got, want $want"; sed 's/^/  | /' "$d/log"; fails=1; return
  fi
  if ! grep -qF -- "$text" "$d/log"; then
    echo "FAIL $name: no '$text' in the log"; sed 's/^/  | /' "$d/log"; fails=1; return
  fi
  for line in "$@"; do
    if ! grep -qxF -- "$line" "$d/github_output"; then
      echo "FAIL $name: output '$line' missing"; sed 's/^/  > /' "$d/github_output"; fails=1; return
    fi
  done
  echo "ok $name"
}

# First release: no tags at all.
d="$(new_case first-release)"
respond "$d" "repos/${REPO}/tags?per_page=100" '[]'
run_case first-release workflow_run 0 "Plan: create v1.0.0" \
  status=create tag=v1.0.0 need_version=true need_v1=true v1_before=

# Ahead of the latest tag: a patch release, v1 moves forward.
d="$(new_case ahead)"
respond "$d" "repos/${REPO}/tags?per_page=100" "$(tags_json "v1.2.3:${OLD}" "v1:${V1}")"
respond "$d" "repos/${REPO}/compare/v1.2.3...${SHA}" '{"status":"ahead"}'
respond "$d" "repos/${REPO}/commits/v1" "{\"sha\":\"${V1}\"}"
respond "$d" "repos/${REPO}/compare/${SHA}...${V1}" '{"status":"behind","behind_by":3}'
run_case ahead workflow_run 0 "Plan: create v1.2.4" \
  status=create tag=v1.2.4 need_version=true need_v1=true "v1_before=${V1}"

# A release:minor label on the PR bumps the minor version.
d="$(new_case minor-label)"
respond "$d" "repos/${REPO}/tags?per_page=100" "$(tags_json "v1.2.3:${OLD}")"
respond "$d" "repos/${REPO}/compare/v1.2.3...${SHA}" '{"status":"ahead"}'
respond "$d" "repos/${REPO}/commits/${SHA}/pulls" '[{"labels":[{"name":"release:minor"}]}]'
run_case minor-label workflow_run 0 "Plan: create v1.3.0" status=create tag=v1.3.0 need_v1=true

# Behind on a workflow_run: a late run for an older main commit. Skip, green.
d="$(new_case behind-run)"
respond "$d" "repos/${REPO}/tags?per_page=100" "$(tags_json "v1.2.3:${OLD}")"
respond "$d" "repos/${REPO}/compare/v1.2.3...${SHA}" '{"status":"behind"}'
run_case behind-run workflow_run 0 "::notice::${SHA} is not ahead of v1.2.3 (behind)" \
  status=stale tag=v1.2.3 need_version=false need_v1=false
if grep -q "commits/v1$" "$TMP/behind-run/calls"; then
  echo "FAIL behind-run: looked up v1 after deciding stale"; fails=1
fi

# Behind on a dispatch: the person asked for this commit, so fail red.
d="$(new_case behind-dispatch)"
respond "$d" "repos/${REPO}/tags?per_page=100" "$(tags_json "v1.2.3:${OLD}")"
respond "$d" "repos/${REPO}/compare/v1.2.3...${SHA}" '{"status":"behind"}'
run_case behind-dispatch workflow_dispatch 1 "::error::${SHA} is not ahead of v1.2.3 (behind)"

# Diverged: the latest tag is not on main. Fail red with the recovery hint.
d="$(new_case diverged)"
respond "$d" "repos/${REPO}/tags?per_page=100" "$(tags_json "v1.2.3:${OLD}")"
respond "$d" "repos/${REPO}/compare/v1.2.3...${SHA}" '{"status":"diverged"}'
run_case diverged workflow_run 1 "::error::v1.2.3 is not on main's history"

# Stale wins over release:major on a late run (recorded behaviour).
d="$(new_case behind-major)"
respond "$d" "repos/${REPO}/tags?per_page=100" "$(tags_json "v1.2.3:${OLD}")"
respond "$d" "repos/${REPO}/compare/v1.2.3...${SHA}" '{"status":"behind"}'
respond "$d" "repos/${REPO}/commits/${SHA}/pulls" '[{"labels":[{"name":"release:major"}]}]'
run_case behind-major workflow_run 0 "is not ahead of v1.2.3" status=stale need_version=false

# release:major on a commit that is ahead: v2 is out of scope, fail.
d="$(new_case ahead-major)"
respond "$d" "repos/${REPO}/tags?per_page=100" "$(tags_json "v1.2.3:${OLD}")"
respond "$d" "repos/${REPO}/compare/v1.2.3...${SHA}" '{"status":"ahead"}'
respond "$d" "repos/${REPO}/commits/${SHA}/pulls" '[{"labels":[{"name":"release:major"}]}]'
run_case ahead-major workflow_run 1 "Labels: release:major"
if [ -s "$TMP/ahead-major/github_output" ]; then
  echo "FAIL ahead-major: wrote outputs"; fails=1
fi

# Already released: the target carries the latest tag. Skip it, v1 already here.
d="$(new_case identical)"
respond "$d" "repos/${REPO}/tags?per_page=100" "$(tags_json "v1.2.3:${SHA}" "v1:${SHA}")"
respond "$d" "repos/${REPO}/compare/v1.2.3...${SHA}" '{"status":"identical"}'
respond "$d" "repos/${REPO}/commits/v1" "{\"sha\":\"${SHA}\"}"
run_case identical workflow_run 0 "Plan: skip v1.2.3" \
  status=skip need_version=false need_v1=false "v1_note=no (already at this commit)"

# Retry after a partial release: the version tag exists on the target but
# moving v1 failed. The plan skips the version and still moves v1.
d="$(new_case identical-v1-absent)"
respond "$d" "repos/${REPO}/tags?per_page=100" "$(tags_json "v1.2.3:${SHA}")"
respond "$d" "repos/${REPO}/compare/v1.2.3...${SHA}" '{"status":"identical"}'
run_case identical-v1-absent workflow_run 0 "Plan: skip v1.2.3" \
  status=skip need_version=false need_v1=true v1_before=

d="$(new_case identical-v1-behind)"
respond "$d" "repos/${REPO}/tags?per_page=100" "$(tags_json "v1.2.3:${SHA}" "v1:${OLD}")"
respond "$d" "repos/${REPO}/compare/v1.2.3...${SHA}" '{"status":"identical"}'
respond "$d" "repos/${REPO}/commits/v1" "{\"sha\":\"${OLD}\"}"
respond "$d" "repos/${REPO}/compare/${SHA}...${OLD}" '{"status":"behind","behind_by":2}'
run_case identical-v1-behind workflow_run 0 "Plan: skip v1.2.3" \
  status=skip need_version=false need_v1=true "v1_before=${OLD}"

# v1 absent: create it.
d="$(new_case v1-absent)"
respond "$d" "repos/${REPO}/tags?per_page=100" "$(tags_json "v1.2.3:${OLD}")"
respond "$d" "repos/${REPO}/compare/v1.2.3...${SHA}" '{"status":"ahead"}'
run_case v1-absent workflow_run 0 "v1 tag is absent" need_v1=true v1_before=

# Target is an ancestor of the current v1: never move v1 backward.
d="$(new_case v1-ahead)"
respond "$d" "repos/${REPO}/tags?per_page=100" "$(tags_json "v1.2.3:${OLD}")"
respond "$d" "repos/${REPO}/compare/v1.2.3...${SHA}" '{"status":"ahead"}'
respond "$d" "repos/${REPO}/commits/v1" "{\"sha\":\"${V1}\"}"
respond "$d" "repos/${REPO}/compare/${SHA}...${V1}" '{"status":"ahead","behind_by":0}'
run_case v1-ahead workflow_run 0 "Skipping v1 move" \
  need_version=true need_v1=false "v1_note=no (target is an ancestor of current v1; not moving backward)"

# API failures never produce a plan.
d="$(new_case tags-fail)"
run_case tags-fail workflow_run 1 "::error::Failed to list tags for ${REPO}"

d="$(new_case labels-fail)"
respond "$d" "repos/${REPO}/tags?per_page=100" "$(tags_json "v1.2.3:${OLD}")"
rm "$d/$(printf '%s' "repos/${REPO}/commits/${SHA}/pulls" | tr '/?&=' '____').json"
run_case labels-fail workflow_run 1 "::error::Failed to read pull request labels"

d="$(new_case compare-fail)"
respond "$d" "repos/${REPO}/tags?per_page=100" "$(tags_json "v1.2.3:${OLD}")"
run_case compare-fail workflow_run 1 "::error::Failed to compare v1.2.3...${SHA}"

# The v1 ancestry compare fails: never go on to plan a v1 move.
d="$(new_case v1-compare-fail)"
respond "$d" "repos/${REPO}/tags?per_page=100" "$(tags_json "v1.2.3:${OLD}")"
respond "$d" "repos/${REPO}/compare/v1.2.3...${SHA}" '{"status":"ahead"}'
respond "$d" "repos/${REPO}/commits/v1" "{\"sha\":\"${V1}\"}"
run_case v1-compare-fail workflow_run 1 "::error::Failed to compare ${SHA}...${V1}"

for c in tags-fail labels-fail compare-fail diverged behind-dispatch v1-compare-fail; do
  if [ -s "$TMP/$c/github_output" ]; then
    echo "FAIL $c: wrote outputs"; fails=1
  fi
done

if [ "$fails" -ne 0 ]; then
  echo "release-plan tests failed"
  exit 1
fi
echo "All release-plan tests passed"
