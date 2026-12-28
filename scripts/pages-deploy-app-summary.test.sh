#!/usr/bin/env bash
# .github#323: pages-deploy-app's job summary says that a failed deploy after
# a release left the published packages alone (the hint the old Storybook
# deploy job gave).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

python3 -I - "$ROOT/.github/workflows/pages-deploy-app.yml" "$T/summary.sh" <<'PY' || fail "workflow structure"
import sys, yaml
wf = yaml.safe_load(open(sys.argv[1]))
steps = [s for j in wf["jobs"].values() for s in j.get("steps", [])]
summary = [s for s in steps if s.get("name") == "Job summary"]
assert len(summary) == 1, "one Job summary step"
s = summary[0]
assert s.get("if") == "${{ always() }}", s.get("if")
assert s["env"].get("JOB_STATUS") == "${{ job.status }}", s["env"]
assert s["env"].get("NEWEST_OUTCOME") == "${{ steps.newest.outcome }}", s["env"]
open(sys.argv[2], "w").write(s["run"])
PY

hint='This deploy runs after release v1.2.3 was published, so the published packages are not affected.'
summary() {
  # newest_release_tag job_status [dry_run] [newest_outcome]
  : > "$T/out"
  env -i PATH="$PATH" GITHUB_STEP_SUMMARY="$T/out" GITHUB_SHA=abc WORKFLOW_REF=r WORKFLOW_SHA=s \
    PROJECT=p ARTIFACT=a MODE=production BRANCH=main URL= DRY_RUN="${3:-false}" FUNCTIONS=false \
    NEWEST_TAG="$1" NEWEST=true LATEST="$1" JOB_STATUS="$2" NEWEST_OUTCOME="${4:-success}" bash "$T/summary.sh"
}
summary v1.2.3 failure
grep -qF "$hint" "$T/out" || fail "a failed release deploy must say the packages are not affected: $(cat "$T/out")"
grep -q 're-run the failed jobs' "$T/out" || fail "the hint must say to re-run the failed jobs"
summary v1.2.3 cancelled
grep -qF "$hint" "$T/out" || fail "a cancelled release deploy must show the hint too"
summary v1.2.3 success
if grep -q 'published packages' "$T/out"; then fail "a successful deploy must not show the hint"; fi
summary "" failure
if grep -q 'published packages' "$T/out"; then fail "a deploy without newest_release_tag must not show the hint"; fi
summary v1.2.3 failure true skipped
if grep -q 'published packages' "$T/out"; then fail "a dry run published nothing, so it must not show the hint"; fi
summary not-a-tag failure false failure
if grep -q 'published packages' "$T/out"; then fail "a tag that failed the release check must not show the hint"; fi
echo "pages-deploy-app-summary tests passed"
