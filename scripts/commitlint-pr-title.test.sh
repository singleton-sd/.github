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
#   (.github#256);
# - a one-commit PR's commit header must leave room for the " (#N)" its
#   squash merge adds (.github#257), measured as the longer of git's
#   subject and commitlint's header; a "gpg:" first line fails (.github#329);
# - squash_merge false drops both squash allowances (.github#315).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
failures=0
bad() { echo "FAIL: $1" >&2; failures=$((failures + 1)); }

python3 -I - "$ROOT/.github/workflows/commitlint.yml" "$T/step.sh" "$ROOT/.github/workflows/self-test.yml" <<'PY'
import sys, yaml
# This repo lands PRs with merge commits only, so its self-test passes
# squash_merge: false (decided on .github#315); keep that from slipping.
selftest = yaml.safe_load(open(sys.argv[3], encoding="utf-8"))
callers = [j for j in selftest["jobs"].values() if str(j.get("uses", "")).startswith("./.github/workflows/commitlint.yml")]
if len(callers) != 1 or (callers[0].get("with") or {}).get("squash_merge") is not False:
    sys.exit(f"self-test.yml must call commitlint.yml once with squash_merge: false, got {[c.get('with') for c in callers]!r}")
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
# .github#315: the tests drive SQUASH_MERGE directly, so pin its mapping.
if env.get("SQUASH_MERGE") != "${{ inputs.squash_merge }}":
    sys.exit(f"the title step's SQUASH_MERGE must be ${{{{ inputs.squash_merge }}}}, got {env.get('SQUASH_MERGE')!r}")
inp = doc[True]["workflow_call"]["inputs"].get("squash_merge") or {}
if inp.get("type") != "boolean" or inp.get("default") is not True:
    sys.exit(f"squash_merge must be a boolean input defaulting to true, got {inp!r}")
if "${{" in step["run"]:
    sys.exit("the title step's run: must not use ${{ }} expressions")
# .github#308: ::stop-commands:: leaves problem matchers on, so setup-node's
# must be removed after it runs and before either lint step prints.
names = [s.get("name") or s.get("uses", "") for s in doc["jobs"]["commitlint"]["steps"]]
at = lambda pred: next((i for i, s in enumerate(doc["jobs"]["commitlint"]["steps"]) if pred(s)), None)
setup = at(lambda s: str(s.get("uses", "")).startswith("actions/setup-node@"))
remove = at(lambda s: s.get("name") == "Remove setup-node problem matchers")
lints = [at(lambda s, n=n: s.get("name") == n) for n in ("Lint commits", "Lint pull request title")]
if setup is None or remove is None or None in lints or not setup < remove < min(lints):
    sys.exit(f"'Remove setup-node problem matchers' must run after setup-node and before both lint steps: {names!r}")
removed = doc["jobs"]["commitlint"]["steps"][remove].get("run", "").split("\n")
for owner in ("tsc", "eslint-stylish", "eslint-compact"):
    if f'echo "::remove-matcher owner={owner}::"' not in removed:
        sys.exit(f"the matcher step must remove owner={owner}")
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
  (cd "$T/work" && env -u PR_NUMBER -u PR_TITLE -u PR_COMMITS -u SQUASH_MERGE LC_ALL=C.UTF-8 GITHUB_WORKSPACE="$T/work" GITHUB_EVENT_NAME="$event" "$@" \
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
# squash_merge false (.github#315): no " (#N)" is added, so 100 is the
# limit; the default (unset, or true) keeps the squash allowance.
t100="fix: $(printf 'x%.0s' $(seq 95))"
t101="fix: $(printf 'x%.0s' $(seq 96))"
run "96-character title, 2 commits, squash_merge false, passes" 0 "found 0 problems, 0 warnings" \
  pull_request PR_NUMBER=5 PR_COMMITS=2 SQUASH_MERGE=false PR_TITLE="$t96"
run "100-character title, 2 commits, squash_merge false, passes" 0 "found 0 problems, 0 warnings" \
  pull_request PR_NUMBER=5 PR_COMMITS=2 SQUASH_MERGE=false PR_TITLE="$t100"
run "101-character title, 2 commits, squash_merge false, fails" 1 \
  "::error::Pull request title is 101 characters; it must be at most 100" \
  pull_request PR_NUMBER=5 PR_COMMITS=2 SQUASH_MERGE=false PR_TITLE="$t101"
run "bad title, squash_merge false: no squash wording" 1 "The merge commit carries it" \
  pull_request PR_NUMBER=5 PR_COMMITS=2 SQUASH_MERGE=false PR_TITLE="Update lockup"
run "96-character title, 2 commits, squash_merge true, fails" 1 "must be at most 95" \
  pull_request PR_NUMBER=5 PR_COMMITS=2 SQUASH_MERGE=true PR_TITLE="$t96"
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
# .github#351: a multi-commit revert title lands without git's SHA line,
# so it cancels nothing; it fails while the repo may squash.
run "two-commit revert: title fails while the repo may squash" 1 "is a revert, and this repo may squash-merge" \
  pull_request PR_NUMBER=5 PR_COMMITS=2 PR_TITLE='revert: feat: add x'
run "two-commit revert(scope)!: title fails while the repo may squash" 1 "is a revert, and this repo may squash-merge" \
  pull_request PR_NUMBER=5 PR_COMMITS=2 PR_TITLE='revert(api)!: feat: add x'
run "two-commit revert: title passes with squash_merge false" 0 "Linting the title" \
  pull_request PR_NUMBER=5 PR_COMMITS=2 SQUASH_MERGE=false PR_TITLE='revert: feat: add x'
run "one-commit revert: title is linted as usual" 0 "Linting the title" \
  pull_request PR_NUMBER=5 PR_COMMITS=1 PR_TITLE='revert: feat: add x'
run "two-commit reverts-named title is not a revert" 0 "Linting the title" \
  pull_request PR_NUMBER=5 PR_COMMITS=2 PR_TITLE='fix: revert: handling'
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

# --- "Check one-commit squash header" (.github#257) ---
python3 -I - "$ROOT/.github/workflows/commitlint.yml" "$T/squash.sh" <<'PY'
import sys, yaml
doc = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))
steps = [s for s in doc["jobs"]["commitlint"]["steps"] if s.get("name") == "Check one-commit squash header"]
if len(steps) != 1:
    sys.exit(f"expected one 'Check one-commit squash header' step, found {len(steps)}")
step = steps[0]
if step.get("if") != "${{ !cancelled() && steps.install.outcome == 'success' && github.event.pull_request.commits == 1 }}":
    sys.exit(f"the squash header step must run on one-commit PRs only, got if: {step.get('if')!r}")
if (step.get("env") or {}).get("SQUASH_MERGE") != "${{ inputs.squash_merge }}":
    sys.exit("the squash header step's SQUASH_MERGE must be ${{ inputs.squash_merge }}")
if "${{" in step["run"]:
    sys.exit("the squash header step's run: must not use ${{ }} expressions")
open(sys.argv[2], "w", encoding="utf-8").write("set -euo pipefail\n" + step["run"])
PY

squash_repo="$T/squash-repo"
git init -q "$squash_repo"
git -C "$squash_repo" -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m "chore: base"
squash_base="$(git -C "$squash_repo" rev-parse HEAD)"

# run_squash <name> <want-exit> <want-substring> <header> [VAR=value ...]
# Commits <header> plus a body to a temp repo and runs the step on it as a
# one-commit PR #5 (" (#5)" is 5 characters, so 95 fits).
run_squash() {
  local name="$1" want_code="$2" want_sub="$3" header="$4" code head
  shift 4
  if [ -n "${NO_BODY:-}" ]; then
    printf '%s' "$header" >"$T/msg"
  else
    printf '%s\n\n%s\n' "$header" "Body line long enough to show that only the header counts, not this paragraph at all." >"$T/msg"
  fi
  git -C "$squash_repo" -c user.name=t -c user.email=t@example.com commit -q --allow-empty --cleanup=verbatim -F "$T/msg"
  head="$(git -C "$squash_repo" rev-parse HEAD)"
  set +e
  (cd "$squash_repo" && env -u SQUASH_MERGE LC_ALL=C.UTF-8 GITHUB_WORKSPACE="$T/work" PR_NUMBER=5 PR_COMMITS=1 HEAD_SHA="$head" "$@" \
    bash "$T/squash.sh") >"$T/out" 2>&1
  code=$?
  set -e
  if [ "$code" -ne "$want_code" ]; then
    bad "${name}: exited ${code}, want ${want_code}: $(cat -A "$T/out")"
  elif ! grep -qF -- "$want_sub" "$T/out"; then
    bad "${name}: want '${want_sub}', got: $(cat -A "$T/out")"
  else
    echo "OK ${name}"
  fi
  git -C "$squash_repo" reset -q --hard "$squash_base"
}

h95="fix: $(printf 'x%.0s' $(seq 90))"
h96="fix: $(printf 'x%.0s' $(seq 91))"
h100="fix: $(printf 'x%.0s' $(seq 95))"
run_squash "95-character one-commit header passes" 0 "One-commit squash header is 95 characters; at most 95" "$h95"
run_squash "96-character one-commit header fails" 1 \
  "::error::The commit header is 96 characters; a squash merge lands this one-commit PR under it plus ' (#5)'" "$h96"
run_squash "96-character one-commit header, squash_merge true, fails" 1 "must be at most 95" "$h96" SQUASH_MERGE=true
run_squash "96-character one-commit header, squash_merge false, not checked" 0 \
  "squash_merge is false: PRs land with a merge commit or a rebase" "$h96" SQUASH_MERGE=false
run_squash "95-character header with CRLF passes" 0 "One-commit squash header is 95 characters" "$h95"$'\r'
# .github#329: the header is the longer of git's subject (the first
# paragraph after blank lines, lines trimmed and joined with a space: the
# squash title) and the first line as written; the raw first line alone
# would read "\n\nfix: ..." as 0 characters. A
# "gpg:" first line fails: commitlint drops it, but a squash lands it.
# Round 1's repro: a short first line with a long second line in the same
# paragraph lands as a 111-character subject.
run_squash "multi-line first paragraph is measured as git's subject" 1 "The commit header is 111 characters" \
  "fix: short"$'\n'"$(printf 'x%.0s' $(seq 90)) continued"
# git trims each line's end and joins with one space: "fix: a  " / "  b"
# lands as "fix: a   b" (10), as git log --format=%s prints it.
run_squash "subject joins trimmed lines with a space" 0 "One-commit squash header is 10 characters" "fix: a  "$'\n'"  b"
# git trims trailing spaces, but a title taken from the first line as
# written may keep them, so they count (fail safe): 95 + 2 is 97.
run_squash "trailing spaces on the first line count" 1 "The commit header is 97 characters" "$h95 "$'\t'
# Only space, tab and CR are blank to git: a no-break-space line stays in
# the first paragraph, so it lands in the title.
run_squash "a no-break-space line is not blank" 1 "The commit header is 108 characters" \
  "fix: short"$'\n\xc2\xa0\n'"$(printf 'x%.0s' $(seq 95))"
NO_BODY=1 run_squash "blank message fails" 1 "::error::The commit message is empty or blank" $'\n \n'
h99="fix: $(printf 'x%.0s' $(seq 94))"
run_squash "header after leading blank lines is measured" 1 "::error::The commit header is 99 characters" $'\n\n'"$h99"
run_squash "header after CRLF blank lines is measured" 1 "(got '$h99')" $'\r\n\r\n'"$h99"
run_squash "gpg: first line fails" 1 "::error::The commit message starts with a 'gpg:' line." $'gpg: Signature made\nfix: x'
run_squash "gpg: line after blank lines fails" 1 "starts with a 'gpg:' line" $'\n gpg: x\nfix: x'
run_squash "95-character header after a blank line passes" 0 "One-commit squash header is 95 characters" $'\n'"$h95"
run_squash "100-character one-commit header fails" 1 "::error::The commit header is 100 characters" "$h100"
# PR #1234: " (#1234)" is 8 characters, so 92 is the limit.
run_squash "93-character header on PR #1234 fails" 1 "must be at most 92" \
  "fix: $(printf 'x%.0s' $(seq 88))" PR_NUMBER=1234
run_squash "92-character header on PR #1234 passes" 0 "One-commit squash header is 92 characters; at most 92" \
  "fix: $(printf 'x%.0s' $(seq 87))" PR_NUMBER=1234
# A lone CR in a failing header is encoded, so no line starts a command.
run_squash "lone CR in a long header is encoded" 1 "%0D::add-mask::x" \
  "fix: $(printf 'x%.0s' $(seq 91))"$'\r'"::add-mask::x"
if grep -q $'\r' "$T/out" || grep -qE '^[[:space:]]*::add-mask' "$T/out"; then
  bad "lone CR in a long header: a raw command line in: $(cat -A "$T/out")"
fi
# A header past the 128 KiB argv limit still gives the error: node reads
# the header from stdin, not argv.
run_squash "140,000-character header fails with the error" 1 "::error::The commit header is 140000 characters" \
  "fix: $(head -c 139995 /dev/zero | tr '\0' x)"
# UTF-16 units: the emoji counts 2, so this 95-code-point header is 96.
run_squash "emoji header counted in UTF-16 units" 1 "The commit header is 96 characters" \
  "fix: 🚀$(printf 'x%.0s' $(seq 89))"
# The header is encoded in the error, so "%" cannot decode to a CR or LF.
run_squash "long header with % is encoded" 1 "(got 'fix: 100%25 $(printf 'x%.0s' $(seq 87))')" \
  "fix: 100% $(printf 'x%.0s' $(seq 87))"
# Messages the shared config ignores are not linted on main either.
# GitHub's Revert button writes 'Revert "<header>"' and a "This reverts
# commit <sha>." line.
# Git's revert form fails while the repo may squash, whatever its length
# (.github#259, #314), and passes with squash_merge false. Without the
# This-reverts line it is length-checked like any header.
revert_msg="Revert \"fix: x\""$'\n\nThis reverts commit 0123456789abcdef0123456789abcdef01234567.'
run_squash "short GitHub Revert fails while the repo may squash" 1 \
  "::error::This one-commit PR is git's revert form, and this repo may squash-merge it" "$revert_msg"
run_squash "GitHub Revert passes with squash_merge false" 0 "squash_merge is false" "$revert_msg" SQUASH_MERGE=false
run_squash "long GitHub Revert fails while the repo may squash" 1 "git's revert form" \
  "Revert \"fix: $(printf 'x%.0s' $(seq 88))\""$'\n\nThis reverts commit 0123456789abcdef0123456789abcdef01234567.'
run_squash "long merge-revert fails while the repo may squash" 1 "git's revert form" \
  "Revert \"Merge pull request #12 from singleton-sd/fix/$(printf 'x%.0s' $(seq 60))\""$'\n\nThis reverts commit 0123456789abcdef0123456789abcdef01234567, reversing\nchanges made to 89abcdef0123456789abcdef0123456789abcdef.'
# .github#351: a typed revert with git's SHA line cancels nothing once
# squashed, so it fails too; without the SHA line it is an ordinary header.
typed_revert_msg="revert: fix: x"$'\n\nThis reverts commit 0123456789abcdef0123456789abcdef01234567.'
run_squash "typed revert fails while the repo may squash" 1 \
  "::error::This one-commit PR is a typed 'revert:' commit" "$typed_revert_msg"
# The analyzer's revertPattern ignores case and allows space before the SHA
# line, so these still cancel unsquashed and must fail too.
sha40=0123456789abcdef0123456789abcdef01234567
for line in "this reverts commit $sha40." "THIS REVERTS COMMIT $sha40." "  This reverts commit $sha40."; do
  run_squash "typed revert with '${line:0:22}' fails" 1 "a typed 'revert:' commit" "revert: fix: x"$'\n\n'"$line"
done
run_squash "typed revert after blank lines fails" 1 "a typed 'revert:' commit" $'\n\n'"$typed_revert_msg"
run_squash "GitHub Revert after blank lines fails" 1 "git's revert form" $'\n\n'"$revert_msg"
run_squash "typed revert passes with squash_merge false" 0 "squash_merge is false" "$typed_revert_msg" SQUASH_MERGE=false
run_squash "typed revert without the SHA line is measured" 0 "One-commit squash header is 14 characters" "revert: fix: x"
run_squash "long Revert header without 'This reverts commit' is checked" 1 "::error::The commit header is 102 characters" \
  "Revert \"fix: $(printf 'x%.0s' $(seq 88))\""
run_squash "long fixup! header is ignored" 0 "ignores this commit message" "fixup! $h96"
# commitlint ignores a semver header such as "chore(x): 1.2.3", but not once
# " (#5)" follows it on main, so a long one still fails.
run_squash "long semver header is checked as it lands" 1 "The commit header is 96 characters" \
  "chore($(printf 'x%.0s' $(seq 82))): 1.2.3"
# The message reaches node on stdin, so a body over the 128 KiB argv limit
# still works.
run_squash "short header with a 200 KiB body passes" 0 "One-commit squash header is 6 characters" \
  "fix: x"$'\n\n'"$(head -c 204800 /dev/zero | tr '\0' 'y')"
run_squash "two commits: title step covers it" 0 "Not a one-commit pull request" "$h96" PR_COMMITS=2
run_squash "no pull request: skipped" 0 "Not a one-commit pull request" "$h96" PR_NUMBER=
run_squash "head that is not a SHA fails" 1 "::error::Pull request head is not a commit SHA." "$h95" HEAD_SHA=--output=x

# .github#308: commitlint output that ends without a LF still resumes
# commands, so the error annotation after it runs. A fake node stands in for
# commitlint's CLI only; the token still comes from the real node.
fakebin="$T/fakebin"
mkdir -p "$fakebin"
real_node="$(command -v node)"
cat >"$fakebin/node" <<EOF
#!/usr/bin/env bash
case "\$1" in
  */cli.js) printf 'partial'; exit 1 ;;
esac
exec "$real_node" "\$@"
EOF
chmod +x "$fakebin/node"
WANT_CMDS="stop-commands resume error" run "title lint output with no final LF" 1 \
  "does not follow the shared commit types" pull_request PR_NUMBER=5 PR_TITLE="fix: x" PATH="$fakebin:$PATH"
git -C "$git_repo" -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m "fix: x"
set +e
(cd "$git_repo" && env LC_ALL=C.UTF-8 GITHUB_WORKSPACE="$T/work" FROM="$base" TO="$(git -C "$git_repo" rev-parse HEAD)" \
  PATH="$fakebin:$PATH" bash "$T/commits.sh") >"$T/out" 2>&1
code=$?
set -e
got="$(commands "$T/out" | paste -sd ' ' -)"
if [ "$code" -ne 1 ] || [ "$got" != "stop-commands resume error" ]; then
  bad "commit lint output with no final LF: exited ${code}, the runner would run '${got}', want 1 and 'stop-commands resume error': $(cat -A "$T/out")"
else
  echo "OK commit lint output with no final LF"
fi
git -C "$git_repo" reset -q --hard "$base"

if [ "$failures" -ne 0 ]; then
  echo "${failures} check(s) failed" >&2
  exit 1
fi
echo "All commitlint PR title and commit checks passed."
