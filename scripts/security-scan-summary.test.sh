#!/usr/bin/env bash
# shellcheck disable=SC2016 # backticks and markup in single quotes are test data
# Tests for security-scan.yml's "Write job summary" step (.github#365):
# result files can carry text from the scanned repo, so the step reads them
# by LF only and shows plain characters, in the step summary and the log.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
failures=0
bad() { echo "FAIL: $1" >&2; failures=$((failures + 1)); }

python3 -I - "$ROOT/.github/workflows/security-scan.yml" "$T/step.sh" <<'PY'
import sys, yaml
doc = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))
steps = [s for job in doc["jobs"].values() for s in job.get("steps", []) if s.get("name") == "Write job summary"]
if len(steps) != 1:
    sys.exit(f"expected one 'Write job summary' step, found {len(steps)}")
if "${{" in steps[0]["run"]:
    sys.exit("the summary step's run: must not use ${{ }} expressions")
open(sys.argv[2], "w", encoding="utf-8").write(steps[0]["run"])
PY

results="$T/security-scan-results"
mkdir -p "$results"
# A lone CR, which Python's text mode would turn into a line break.
printf 'pass\n0\nx\r::stop-commands::tok\rmore\n\n' >"$results/actionlint"
printf '%s\n' pass 0 "" "enforced=high warn=medium/low/informational" >"$results/zizmor"
# A rule ID that splitlines() would split (U+2028), and one with markdown,
# HTML and the legacy ##[ command form.
printf 'pass\n2\nz\342\200\250status forged\n\n' >"$results/gitleaks"
# runner-policy's note on a public repo, with parentheses.
printf '%s\n' skip 0 "" "skipped: not a private repository (or visibility unknown)" >"$results/dependency-review"
printf '%s\n' warn 1 '`<img src=https://e.example/x.png>` [ok](https://e.example) ##[warning]legacy' "" >"$results/caller-contract"
: >"$results/runner-policy"

: >"$T/summary"
set +e
env RUNNER_TEMP="$T" GITHUB_STEP_SUMMARY="$T/summary" WORKFLOW_REF='o/r/.github/workflows/x.yml@refs/heads/feat`<img src=//e.example/x>`' \
  HEAD_SHA=abc WORKFLOW_SHA=def FAIL_ON_FINDINGS=true bash "$T/step.sh" >"$T/out" 2>&1
code=$?
set -e

summary="$(cat "$T/summary")"
[ "$code" -eq 1 ] || bad "exited ${code}, want 1 (an empty runner-policy result is missing): $(cat "$T/out")"
grep -qF -- '- **runner-policy**: missing' "$T/summary" || bad "an empty result file is not shown as missing: ${summary}"
grep -qF '::error::security-scan failed: runner-policy' "$T/out" || bad "the failure is not reported: $(cat "$T/out")"
grep -qF -- '- **gitleaks**: pass (count 2; rules: z?status forged)' "$T/summary" ||
  bad "a U+2028 in a rule ID split the result fields: ${summary}"
if grep -qE '[`<>]|\[|\]|##' <<<"$(grep -F -- '- **caller-contract**' "$T/summary")"; then
  bad "markdown, HTML or ##[ from a result file reached the summary: ${summary}"
fi
grep -qF -- '- **actionlint**: pass (count 0; rules: x?::stop-commands::tok?more)' "$T/summary" ||
  bad "a lone CR in a rule list split the result fields: ${summary}"
grep -qF -- '- **zizmor**: pass (count 0; enforced=high warn=medium/low/informational)' "$T/summary" ||
  bad "a plain note changed: ${summary}"
grep -qF -- '- workflow_ref: `o/r/.github/workflows/x.yml@refs/heads/feat??img src=//e.example/x??`' "$T/summary" ||
  bad "markup in workflow_ref reached the summary: ${summary}"
grep -qF -- '- **dependency-review**: skip (count 0; skipped: not a private repository (or visibility unknown))' "$T/summary" ||
  bad "a plain note changed: ${summary}"
if grep -qE '##\[|^::' <<<"$(grep -v '^::error::security-scan failed: runner-policy$' "$T/out")"; then
  bad "the log has a workflow command from a result file: $(cat "$T/out")"
fi

if [ "$failures" -ne 0 ]; then
  echo "${failures} check(s) failed" >&2
  exit 1
fi
echo "security-scan summary tests passed"
