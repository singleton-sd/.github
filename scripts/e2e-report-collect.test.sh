#!/usr/bin/env bash
# .github#512: pages-build-app.yml keeps the e2e report as an artifact, also
# when e2e fails. Runs the "Collect the e2e report" step as it is, and checks
# when the report steps run.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WF="$ROOT/.github/workflows/pages-build-app.yml"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }
COLLECT="$T/collect.sh"
python3 - "$WF" "$COLLECT" <<'PY' || fail "could not extract the collect step from pages-build-app.yml"
import sys, yaml
steps = yaml.safe_load(open(sys.argv[1]))["jobs"]["build"]["steps"]
step = next(s for s in steps if s.get("name") == "Collect the e2e report")
assert step["env"] == {
    "WORKING_DIRECTORY": "${{ inputs.working_directory }}",
    "E2E_REPORT_PATHS": "${{ inputs.e2e_report_paths }}",
}, step["env"]
open(sys.argv[2], "w").write(step["run"])
PY

ws="$T/ws"
app="$ws/app"
out="$T/temp/pages-e2e-report"
output="$T/output"
reset() {
  rm -rf "$ws" "$T/temp" "$T/outside"
  mkdir -p "$T/temp" "$app/playwright-report/data" "$app/test-results/one" "$T/outside"
  echo report > "$app/playwright-report/index.html"
  echo shot > "$app/playwright-report/data/a.png"
  echo trace > "$app/test-results/one/trace.zip"
  echo secret > "$T/outside/secret"
}
collect() {
  : > "$output"
  env GITHUB_WORKSPACE="$ws" WORKING_DIRECTORY=app E2E_REPORT_PATHS="$1" RUNNER_TEMP="$T/temp" \
    GITHUB_OUTPUT="$output" bash "$COLLECT"
}
collected() { [ "$(cat "$output")" = "collected=true" ]; }
expect_fail() {
  local want="$1" paths="$2" got
  if got="$(collect "$paths" 2>&1)"; then fail "expected failure: $paths"; fi
  case "$got" in *"$want"*) ;; *) fail "expected '$want' in: $got" ;; esac
  if [ -e "$out" ] || collected; then fail "a refused report must leave nothing to upload: $paths"; fi
}

reset
collect "playwright-report ./test-results" >/dev/null || fail "a plain report should pass"
collected || fail "a collected report must be uploaded"
[ "$(cd "$out" && find . -type f | sort | tr '\n' ' ')" = "./playwright-report/data/a.png ./playwright-report/index.html ./test-results/one/trace.zip " ] ||
  fail "the artifact must hold the named folders: $(cd "$out" && find . -type f)"

# One folder keeps its name too, and nothing from an earlier job stays.
echo old > "$out/old"
collect "test-results" >/dev/null || fail "one folder should pass"
[ -f "$out/test-results/one/trace.zip" ] && [ ! -e "$out/old" ] && [ ! -e "$out/playwright-report" ] || fail "wrong content for one folder"

# A planted link in place of the output folder is replaced, not followed.
reset
ln -s "$T/outside" "$out"
collect "test-results" >/dev/null || fail "a planted output link should be replaced"
[ ! -L "$out" ] && [ -f "$T/outside/secret" ] && [ ! -e "$T/outside/test-results" ] || fail "followed a planted output link"

# A folder inside another one on the list.
reset
collect "playwright-report playwright-report/data" >/dev/null || fail "overlapping folders should pass"
[ -f "$out/playwright-report/data/a.png" ] || fail "overlapping folders lost a file"

# Names that upload-artifact refuses are changed, in folders too, and two
# names that become the same keep both files.
reset
mkdir "$app/test-results/a: b"
echo 1 > "$app/test-results/a: b/home: \"x\".png"
echo 2 > "$app/test-results/a: b/home? \"x\".png"
echo 3 > "$app/test-results/a: b/"$'line\nbreak.png'
collect "test-results" >/dev/null || fail "odd file names should pass"
[ "$(cd "$out/test-results/a_ b" && find . -type f | LC_ALL=C sort | tr '\n' '|')" = "./2-home_ _x_.png|./home_ _x_.png|./line_break.png|" ] ||
  fail "wrong names: $(find "$out")"
[ "$(cat "$out/test-results/a_ b/"*home* | sort | tr -d '\n')" = "12" ] || fail "a renamed file was lost"

# Unreadable content is refused by name (root can read everything).
if [ "$(id -u)" -ne 0 ]; then
  reset
  chmod 000 "$app/test-results/one/trace.zip"
  expect_fail "cannot read" "test-results"
  reset
  mkdir "$app/test-results/locked" && chmod 000 "$app/test-results/locked"
  expect_fail "cannot read" "test-results"
  chmod 700 "$app/test-results/locked"
fi

# A folder e2e did not write is a warning. With none at all there is nothing
# to upload, not even an earlier job's report, and the job goes on: some
# folders are written only when a test fails.
reset
got="$(collect "playwright-report missing")" || fail "one missing folder should pass"
case "$got" in *"::warning"*"missing does not exist"*) ;; *) fail "no warning for a missing folder: $got" ;; esac
mkdir -p "$out" && echo old > "$out/old"
got="$(collect "missing")" || fail "no report at all should not fail the job"
case "$got" in *"::warning"*"missing does not exist"*) ;; *) fail "no warning for no report: $got" ;; esac
if [ -e "$out" ] || collected; then fail "no report must leave nothing to upload"; fi
reset
expect_fail "not a folder inside" ".."
expect_fail "not a folder inside" "../other"
expect_fail "not a folder inside" "."
expect_fail "not a folder inside" "$T/outside"
echo x > "$app/file"
expect_fail "is not a folder" "file"
ln -s "$T/outside" "$app/linked"
expect_fail "goes through a symlink" "linked"
mkdir "$T/outside/sub"
expect_fail "goes through a symlink" "linked/sub"
ln -s "$T/outside/secret" "$app/test-results/one/leak"
expect_fail "symlink or a special file" "playwright-report test-results"
reset
ln -s "$T/outside" "$app/test-results/one/dir"
expect_fail "symlink or a special file" "test-results"
reset
mkfifo "$app/test-results/pipe"
expect_fail "symlink or a special file" "test-results"
reset
rm -rf "$app" && mkdir -p "$T/outside/test-results" && ln -s "$T/outside" "$app"
expect_fail "resolves outside the workspace" "test-results"
echo "OK collect"

# When the steps run: after a passed or a failed e2e, never without the
# input, and before anything that a failed e2e skips.
STEPS="$T/steps.py"
cat > "$STEPS" <<'PY'
import sys, yaml
wf = yaml.safe_load(open(sys.argv[1]))
steps = wf["jobs"]["build"]["steps"]
names = [s.get("name") for s in steps]
e2e, collect, upload = (names.index(n) for n in ("Run e2e", "Collect the e2e report", "Upload the e2e report"))
errors = []
if not e2e < collect < upload or upload != collect + 1:
    errors.append("the report steps must come right after each other, after Run e2e")
if steps[e2e].get("id") != "e2e" or steps[e2e].get("continue-on-error"):
    errors.append("Run e2e must keep its id and fail the job")
want = "${{ !cancelled() && inputs.e2e_report_name != '' && (steps.e2e.outcome == 'success' || steps.e2e.outcome == 'failure') }}"
if steps[collect].get("if") != want or steps[collect].get("id") != "e2e-report":
    errors.append(f"the collect step must run on: {want}")
if steps[upload].get("if") != "${{ !cancelled() && steps.e2e-report.outputs.collected == 'true' }}":
    errors.append("the upload must need a collected report, and must run after a failed e2e")
summary = steps[names.index("Write job summary")]["env"]["E2E_REPORT"]
if steps[upload].get("id") != "e2e-report-upload" or "steps.e2e-report-upload.outputs.artifact-id != ''" not in summary:
    errors.append("the job summary must name the report only when it was uploaded")
w = steps[upload]["with"]
if w["path"] != "${{ runner.temp }}/pages-e2e-report" or '"${RUNNER_TEMP}/pages-e2e-report"' not in steps[collect]["run"]:
    errors.append("the upload must take only the collected folder")
if w["name"] != "${{ inputs.e2e_report_name }}" or not 0 < w["retention-days"] <= 14:
    errors.append("the upload must use the caller's name and keep it 14 days or less")
if any(s.get("continue-on-error") for s in (steps[collect], steps[upload])):
    errors.append("a refused report must fail the job")
for job in ("config", "build"):
    guard = next(s for s in wf["jobs"][job]["steps"] if s.get("name") == "Validate inputs")
    for name in ("e2e_report_name", "e2e_report_paths"):
        if guard["env"].get(name.upper()) != "${{ inputs.%s }}" % name:
            errors.append(f"{job}: Validate inputs must get {name}")
sys.exit("\n".join(errors) or 0)
PY
python3 "$STEPS" "$WF" || fail "report steps"
mutant() {
  python3 - "$WF" "$T/mutant.yml" "$2" "$3" <<'PY' || fail "mutant '$1' changes nothing"
import sys
s = open(sys.argv[1]).read()
if sys.argv[3] not in s: sys.exit(1)
open(sys.argv[2], "w").write(s.replace(sys.argv[3], sys.argv[4]))
PY
  if python3 "$STEPS" "$T/mutant.yml" 2>/dev/null; then fail "mutant '$1' passed"; fi
}
mutant "nothing after a failed e2e" " || steps.e2e.outcome == 'failure')" ")"
mutant "upload skipped after a failed e2e" "!cancelled() && steps.e2e-report" "steps.e2e-report"
mutant "always on" "inputs.e2e_report_name != '' && (steps" "(steps"
# shellcheck disable=SC2016 # literal text of the workflow
mutant "upload straight from the workspace" 'path: ${{ runner.temp }}/pages-e2e-report' 'path: ${{ inputs.working_directory }}/test-results'
# shellcheck disable=SC2016 # literal text of the workflow
mutant "paths not validated" '          E2E_REPORT_PATHS: ${{ inputs.e2e_report_paths }}
          KEY_PREFIXES' '          KEY_PREFIXES'
echo "OK steps"
echo "e2e-report-collect tests passed"
