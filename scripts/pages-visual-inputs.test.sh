#!/usr/bin/env bash
# Tests the inline input checks of pages-visual.yml (BEGIN/END
# pages-visual-inputs) and the visual fixture self-test uses (.github#127).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

python3 -I - "$ROOT/.github/workflows/pages-visual.yml" "$T/inputs.sh" <<'PY' || fail "could not extract pages-visual-inputs"
import re, sys, textwrap
found = re.findall(r"# BEGIN pages-visual-inputs\n(.*?)\n *# END pages-visual-inputs", open(sys.argv[1]).read(), re.S)
if len(found) != 1:
    sys.exit(f"expected one pages-visual-inputs block, found {len(found)}")
open(sys.argv[2], "w").write("set -euo pipefail\nsource \"$WORKSPACE_PATH_SH\"\n" + textwrap.dedent(found[0]) + "\n")
PY

mkdir -p "$T/ws"
run() {
  # event dry_run script report_name preview_url report_url (DIST_PATH from the caller, default dist)
  WORKSPACE_PATH_SH="$ROOT/scripts/workspace-path.sh" GITHUB_WORKSPACE="$T/ws" WORKING_DIRECTORY=. REPORT_PATH=test-results/visual \
    DIST_PATH="${DIST_PATH-dist}" EVENT_NAME="$1" DRY_RUN="$2" VISUAL_SCRIPT="$3" REPORT_NAME="$4" PREVIEW_URL="${5:-}" REPORT_URL="${6:-}" \
    bash "$T/inputs.sh" >"$T/out" 2>&1
}
run pull_request false test:visual visual-report || fail "defaults should pass: $(cat "$T/out")"
run push true test:visual visual-report || fail "dry_run on push should pass"
run pull_request false visual site.a_b-1 "https://x.example/pr-preview/pr-7/" "https://x.example/pr-preview/pr-7/visual/" || fail "URLs should pass: $(cat "$T/out")"
if run push false test:visual visual-report; then fail "a push without dry_run should fail"; fi
grep -q 'runs on pull_request events' "$T/out" || fail "no error for a push without dry_run"
# shellcheck disable=SC2016 # literal shell characters
for bad in 'test;id' 'test $(id)' '-x' ':x' "a'b" ''; do
  if run pull_request false "$bad" visual-report; then fail "visual_script '${bad}' should fail"; fi
  grep -q 'visual_script must be one package.json script name' "$T/out" || fail "no error for visual_script '${bad}'"
done
for bad in 'a/b' '-a' '' 'a b' "$(printf 'a%.0s' $(seq 1 62))"; do
  if run pull_request false test:visual "$bad"; then fail "report_name '${bad}' should fail"; fi
done
for bad in 'http://x.example/' 'https://x.example/a b' 'https://x.example/)(' 'javascript:alert(1)' 'https://x.example/"'; do
  if run pull_request false test:visual visual-report "$bad"; then fail "preview_url '${bad}' should fail"; fi
  if run pull_request false test:visual visual-report "" "$bad"; then fail "report_url '${bad}' should fail"; fi
done

# dist_path: validated like pages-build.yml's, and used for the base folder.
for good in dist build out/site; do
  DIST_PATH="$good" run pull_request false test:visual visual-report || fail "dist_path '${good}' should pass: $(cat "$T/out")"
done
for bad in '' '/tmp/dist' '../dist' 'dist/../..' 'a b' 'dist;id'; do
  if DIST_PATH="$bad" run pull_request false test:visual visual-report; then fail "dist_path '${bad}' should fail"; fi
  grep -q 'dist_path' "$T/out" || fail "no dist_path error for '${bad}'"
done
grep -qF "format('{0}/{1}', steps.base.outputs.dir, inputs.dist_path)" "$ROOT/.github/workflows/pages-visual.yml" \
  || fail "VISUAL_BASE_DIR must use inputs.dist_path"
grep -q "format('{0}/dist'" "$ROOT/.github/workflows/pages-visual.yml" && fail "VISUAL_BASE_DIR still hardcodes dist"
python3 -I - "$ROOT/.github/workflows/pages-visual.yml" <<'PY' || fail "dist_path input must default to dist"
import re, sys
m = re.search(r"\n      dist_path:\n(?:        .*\n)*?        default: (\S+)\n", open(sys.argv[1]).read())
sys.exit(0 if m and m.group(1) == "dist" else 1)
PY

# The fixture: one changed and one unchanged page against a base build.
cp -R "$ROOT/tests/fixtures/pages-visual" "$T/head"
mkdir -p "$T/head/.visual-base" && cp -R "$ROOT/tests/fixtures/pages-visual" "$T/head/.visual-base/site"
(cd "$T/head/.visual-base/site" && node ./build.mjs)
(cd "$T/head" && node ./build.mjs && VISUAL_BASE_DIR="$T/head/.visual-base/site/dist" VISUAL_SKIP_BASE=0 VISUAL_HEAD_SHA=abc VISUAL_BASE_SHA=def node ./visual.mjs >/dev/null)
got="$(python3 -I -c 'import json,sys; m=json.load(open(sys.argv[1])); s=m["summary"]; print(m["headSha"], s["hasDiffs"], s["changed"], s["new"], s["unchanged"], s["changedRoutes"])' "$T/head/test-results/visual/manifest.json")"
[ "$got" = "abc True 1 0 1 ['/changed/']" ] || fail "fixture manifest: ${got}"
(cd "$T/head" && VISUAL_SKIP_BASE=1 VISUAL_HEAD_SHA=abc node ./visual.mjs >/dev/null)
got="$(python3 -I -c 'import json,sys; s=json.load(open(sys.argv[1]))["summary"]; print(s["new"], s["unchanged"])' "$T/head/test-results/visual/manifest.json")"
[ "$got" = "2 0" ] || fail "fixture without a base: ${got}"

echo "pages-visual-inputs tests passed"
