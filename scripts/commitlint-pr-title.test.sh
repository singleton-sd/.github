#!/usr/bin/env bash
# .github#192: commitlint.yml lints the pull request title with the shared
# rules, because a squash merge lands the PR on main under its title and
# release-version.yml picks the release from that line.
# Runs the workflow's "Lint pull request title" step with the real
# commitlint from release/commitlint (installed into a scratch copy with
# --ignore-scripts when release/commitlint/node_modules is missing):
# - "Update lockup" fails and "fix: update lockup" passes, on pull_request
#   and pull_request_target;
# - an event with no pull request (push, merge_group) skips with exit 0;
# - commitlint's default ignores ("Merge branch ...", "fixup! ...") do not
#   apply (GitHub's Revert "..." title is allowed on a one-commit PR), and a multi-commit PR's title leaves room for " (#N)" under the
#   100-character header limit;
# - a title with CR, LF or % fails with the value encoded, and no raw CR
#   reaches the log; commitlint's echo of the title prints with workflow
#   commands stopped, so "::cmd::" or "##[cmd]" in it is not run;
# - the "Lint commits" step prints commit messages only while workflow
#   commands are stopped, so a body line such as "::stop-commands::x",
#   "##[add-mask]x" or a CR followed by "::add-mask::x" is not run
#   (.github#256).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
failures=0
bad() { echo "FAIL: $1" >&2; failures=$((failures + 1)); }

python3 -I - "$ROOT/.github/workflows/commitlint.yml" "$T/step.sh" <<'PY'
import sys, yaml
doc = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))
steps = [s for s in doc["jobs"]["commitlint"]["steps"] if s.get("name") == "Lint pull request title"]
if len(steps) != 1:
    sys.exit(f"expected one 'Lint pull request title' step, found {len(steps)}")
step = steps[0]
env = step.get("env") or {}
title = env.get("PR_TITLE", "")
# The title reaches the shell only through env:, never in run:.
if title != "${{ github.event.pull_request.title }}":
    sys.exit(f"PR_TITLE must come from github.event.pull_request.title, got {title!r}")
if "${{" in step["run"]:
    sys.exit("the title step's run: must not use ${{ }} expressions")
open(sys.argv[2], "w", encoding="utf-8").write("set -euo pipefail\n" + step["run"])
PY

# The step reads the shared config from
# $GITHUB_WORKSPACE/.github-workflows-src/release/commitlint.
tool="$T/work/.github-workflows-src/release/commitlint"
mkdir -p "$tool"
cp "$ROOT/release/commitlint/commitlint.config.mjs" "$ROOT/release/commitlint/commitlint.title.config.mjs" "$tool/"
if [ -d "$ROOT/release/commitlint/node_modules/@commitlint/cli" ]; then
  ln -s "$ROOT/release/commitlint/node_modules" "$tool/node_modules"
else
  cp "$ROOT/release/commitlint/package.json" "$ROOT/release/commitlint/package-lock.json" "$tool/"
  (cd "$tool" && bash "$ROOT/scripts/npm-network-retry.sh" npm ci --ignore-scripts --no-audit --no-fund >"$T/npm.log" 2>&1) ||
    { cat "$T/npm.log" >&2; echo "FAIL: could not install commitlint" >&2; exit 1; }
fi

# commands <log>: the workflow commands the runner would run, one per line,
# reading the log as it does (actions/runner ActionCommandManager): a line
# ends at LF, CR LF or a lone CR; "::cmd props::data" counts when the trimmed
# line starts with it (props may hold single colons), and otherwise the
# legacy "##[cmd props]data" counts anywhere in the line; after
# ::stop-commands::<token> only the <token> command (either form) is read.
commands() {
  python3 -I - "$1" <<'PY'
import re, sys
text = open(sys.argv[1], encoding="utf-8", errors="replace").read()
V2 = re.compile(r"::([^\s:]+)(?: (?:(?!::).)*)?::(.*)$")
V1 = re.compile(r"##\[([^\]\s]+)(?: [^\]]*)?\](.*)$")
stopped = None
for line in re.split(r"\r\n|\r|\n", text):
    m = V2.match(line.strip()) or V1.search(line)
    if not m:
        continue
    name, data = m.group(1), m.group(2)
    if stopped is not None:
        if name == stopped:
            print("resume")
            stopped = None
        continue
    print(name)
    if name == "stop-commands":
        stopped = data
if stopped is not None:
    print("never-resumed")
PY
}

# run <name> <want-exit> <want-substring> <event> [VAR=value ...]
run() {
  local name="$1" want_code="$2" want_sub="$3" event="$4" code
  shift 4
  set +e
  (cd "$T/work" && env -u PR_NUMBER -u PR_TITLE -u PR_COMMITS LC_ALL=C.UTF-8 GITHUB_WORKSPACE="$T/work" GITHUB_EVENT_NAME="$event" "$@" \
    bash "$T/step.sh") >"$T/out" 2>&1
  code=$?
  set -e
  if [ "$code" -ne "$want_code" ]; then
    bad "${name}: exited ${code}, want ${want_code}: $(cat -A "$T/out")"
  elif LC_ALL=C grep -q $'\r' "$T/out"; then
    bad "${name}: a raw CR reached the log: $(cat -A "$T/out")"
  elif got="$(commands "$T/out" | paste -sd ' ' -)"; [ -n "${WANT_CMDS+x}" ] && [ "$got" != "${WANT_CMDS}" ]; then
    bad "${name}: the runner would run '${got}', want '${WANT_CMDS}': $(cat -A "$T/out")"
  elif ! [[ "${got}" =~ ^(stop-commands\ resume)?(\ ?error)?$ ]]; then
    bad "${name}: the runner would run '${got}', want at most 'stop-commands resume error': $(cat -A "$T/out")"
  elif ! grep -qF -- "$want_sub" "$T/out"; then
    bad "${name}: want '${want_sub}', got: $(cat -A "$T/out")"
  else
    echo "OK ${name}"
  fi
}

for event in pull_request pull_request_target; do
  run "${event}: 'Update lockup' fails" 1 \
    "::error::Pull request title 'Update lockup' does not follow the shared commit types." \
    "$event" PR_NUMBER=5 PR_TITLE="Update lockup"
  run "${event}: 'fix: update lockup' passes" 0 "found 0 problems, 0 warnings" \
    "$event" PR_NUMBER=5 PR_TITLE="fix: update lockup"
done
run "scoped breaking feat passes" 0 "found 0 problems, 0 warnings" \
  pull_request PR_NUMBER=5 PR_TITLE="feat(api)!: drop v0 routes"
# Dependabot shortens its commit header, not its PR title: a long grouped
# bump title passes (no header length limit for titles), a bad type does not.
long="chore(deps): bump actions/create-github-app-token from 3.4.0 to 3.5.0 in the third-party group across 1 directory"
run "long Dependabot title passes" 0 "found 0 problems, 0 warnings" \
  pull_request PR_NUMBER=5 PR_TITLE="$long"
run "long title with no type fails" 1 "type may not be empty" \
  pull_request PR_NUMBER=5 PR_TITLE="Bump actions/create-github-app-token from 3.4.0 to 3.5.0 in the third-party group across 1 directory"
# A squash merge of a multi-commit PR adds " (#5)" (5 characters here) to
# the title, and the push lint caps the header at 100: 95 is the limit.
t95="fix: $(printf 'x%.0s' $(seq 90))"
t96="fix: $(printf 'x%.0s' $(seq 91))"
run "95-character title, 2 commits, passes" 0 "found 0 problems, 0 warnings" \
  pull_request PR_NUMBER=5 PR_COMMITS=2 PR_TITLE="$t95"
run "96-character title, 2 commits, fails" 1 \
  "::error::Pull request title is 96 characters; with ' (#5)' added by a squash merge it must be at most 95" \
  pull_request PR_NUMBER=5 PR_COMMITS=2 PR_TITLE="$t96"
run "long Dependabot title, 1 commit, passes" 0 "found 0 problems, 0 warnings" \
  pull_request PR_NUMBER=5 PR_COMMITS=1 PR_TITLE="$long"
# Counted in UTF-16 units, as commitlint does: the emoji counts 2, so this
# 95-code-point title is 96 and fails (the runner locale is C.UTF-8,
# where bash counts code points).
emoji="fix: 🚀$(printf 'x%.0s' $(seq 89))"
run "emoji title counted in UTF-16 units" 1 "Pull request title is 96 characters" \
  pull_request PR_NUMBER=5 PR_COMMITS=2 PR_TITLE="$emoji"
# commitlint's default ignores do not apply to titles (each of these passes
# the base config).
for title in "Merge branch 'main' into feat/x" "Merge pull request #3 from o/x" 'Reapply "feat: x"' \
  "Automatic merge from release" "fixup! fix: x" "amend! fix: x"; do
  run "ignored-by-default '${title}' fails" 1 "does not follow the shared commit types" \
    pull_request PR_NUMBER=5 PR_COMMITS=2 PR_TITLE="$title"
done
# A one-commit PR titled Revert "..." (GitHub's Revert button) is not
# linted: its commit lands, not the title. With more commits the title lands
# and must have a type.
run "one-commit Revert PR passes" 0 "One-commit revert PR" \
  pull_request PR_NUMBER=5 PR_COMMITS=1 PR_TITLE='Revert "feat: add x"'
run "two-commit Revert title fails" 1 "does not follow the shared commit types" \
  pull_request PR_NUMBER=5 PR_COMMITS=2 PR_TITLE='Revert "feat: add x"'
run "capitalised type fails" 1 "does not follow the shared commit types" \
  pull_request PR_NUMBER=5 PR_TITLE="Fix: update lockup"

# No pull request in the event: nothing to lint, and no failure.
run "push: skipped" 0 "No pull request in this push event; no title to lint." push
run "merge_group: skipped" 0 "No pull request in this merge_group event; no title to lint." merge_group

# Workflow-command encoding (.github#197, #243).
run "title with CR, LF and %" 1 \
  "::error::Pull request title must be one line (got 'fix: x%0D%0A::stop-commands::y%25'). The check reads" \
  pull_request PR_NUMBER=5 PR_TITLE=$'fix: x\r\n::stop-commands::y%'
run "title with %" 1 "::error::Pull request title '100%25 done' does not follow" \
  pull_request PR_NUMBER=5 PR_TITLE="100% done"
run "title starting with ::" 1 "::error::Pull request title '::stop-commands::x' does not follow" \
  pull_request PR_NUMBER=5 PR_TITLE="::stop-commands::x"
# The title is data, not shell: command substitution is not run.
# shellcheck disable=SC2016 # the literal $(...) is the point
run "title with \$(...)" 1 "Pull request title 'fix \$(touch pwned)' does not follow" \
  pull_request PR_NUMBER=5 PR_TITLE='fix $(touch pwned)'
[ ! -e "$T/work/pwned" ] || bad "the title was run as shell"
# The runner reads "##[cmd]" anywhere in a line, so commitlint's echo of the
# title must print with commands stopped; the error still runs after the
# resume.
WANT_CMDS="stop-commands resume error" run "title with '##[add-mask]' and '##[stop-commands]'" 1 \
  "::error::Pull request title 'Update ##[add-mask]x ##[stop-commands]y' does not follow" \
  pull_request PR_NUMBER=5 PR_TITLE="Update ##[add-mask]x ##[stop-commands]y"
WANT_CMDS="stop-commands resume" run "good title with '##[set-output name=a;]b'" 0 "found 0 problems" \
  pull_request PR_NUMBER=5 PR_TITLE="fix: x ##[set-output name=a;]b"
WANT_CMDS="stop-commands resume error" run "title '::set-output name=a::b'" 1 "subject may not be empty" \
  pull_request PR_NUMBER=5 PR_TITLE="::set-output name=a::b"

# --- "Lint commits" (.github#256) ---
python3 -I - "$ROOT/.github/workflows/commitlint.yml" "$T/commits.sh" <<'PY'
import sys, yaml
doc = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))
steps = [s for s in doc["jobs"]["commitlint"]["steps"] if s.get("name") == "Lint commits"]
if len(steps) != 1:
    sys.exit(f"expected one 'Lint commits' step, found {len(steps)}")
if "${{" in steps[0]["run"]:
    sys.exit("the commit step's run: must not use ${{ }} expressions")
open(sys.argv[2], "w", encoding="utf-8").write("set -euo pipefail\n" + steps[0]["run"])
PY

git_repo="$T/repo"
git init -q "$git_repo"
git -C "$git_repo" -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m "chore: base"
base="$(git -C "$git_repo" rev-parse HEAD)"

# run_commits <name> <want-exit> <want-commands> <want-substring> <message>
run_commits() {
  local name="$1" want_code="$2" want_cmds="$3" want_sub="$4" msg="$5" code head got
  git -C "$git_repo" -c user.name=t -c user.email=t@example.com commit -q --allow-empty --cleanup=verbatim -m "$msg"
  head="$(git -C "$git_repo" rev-parse HEAD)"
  set +e
  (cd "$git_repo" && env LC_ALL=C.UTF-8 GITHUB_WORKSPACE="$T/work" FROM="$base" TO="$head" \
    bash "$T/commits.sh") >"$T/out" 2>&1
  code=$?
  set -e
  got="$(commands "$T/out" | paste -sd ' ' -)"
  if [ "$code" -ne "$want_code" ]; then
    bad "${name}: exited ${code}, want ${want_code}: $(cat -A "$T/out")"
  elif [ "$got" != "$want_cmds" ]; then
    bad "${name}: the runner would run '${got}', want '${want_cmds}': $(cat -A "$T/out")"
  elif ! grep -qF -- "$want_sub" "$T/out"; then
    bad "${name}: want '${want_sub}', got: $(cat -A "$T/out")"
  else
    echo "OK ${name}"
  fi
  git -C "$git_repo" reset -q --hard "$base"
}

run_commits "commit body '::stop-commands::x' line, good header" 0 "stop-commands resume" \
  "found 0 problems, 0 warnings" $'fix: x\n\n::stop-commands::x\n::add-mask::y'
run_commits "commit body with CR then '::add-mask::y', good header" 0 "stop-commands resume" \
  "found 0 problems, 0 warnings" $'fix: x\n\nsee\r::add-mask::y\r::stop-commands::z'
run_commits "bad header with a '::' body line" 1 "stop-commands resume error" \
  "::error::commitlint failed (exit 1; see the report above). If it lists problems" \
  $'Update lockup\n\n::stop-commands::x\n::warning::y'
run_commits "header '::stop-commands::x'" 1 "stop-commands resume error" \
  "subject may not be empty" "::stop-commands::x"
run_commits "commit body with '##[' and '::set-output' lines, good header" 0 "stop-commands resume" \
  "found 0 problems, 0 warnings" $'fix: x\n\nsee ##[add-mask]y and ##[stop-commands]z\n::set-output name=a::b\n::warning file=a:b,line=1::c'
run_commits "bad header with '##[stop-commands]x'" 1 "stop-commands resume error" \
  "subject may not be empty" "##[stop-commands]x"

if [ "$failures" -ne 0 ]; then
  echo "${failures} check(s) failed" >&2
  exit 1
fi
echo "All commitlint PR title and commit checks passed."
