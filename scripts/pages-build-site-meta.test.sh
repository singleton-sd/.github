#!/usr/bin/env bash
# Tests the inline blocks that pages-build.yml and pages-build-app-config.yml
# share for browser_test_script and the site_url / site_title outputs
# (.github#128): the BEGIN/END browser-test-script-check, browser-test-run and
# site-meta markers. Both workflows must hold the same blocks.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

WORKFLOWS=(pages-build.yml pages-build-app-config.yml)

# 1. Extract each block from both workflows; they must match.
python3 -I - "$ROOT/.github/workflows" "$T" "${WORKFLOWS[@]}" <<'PY' || fail "could not extract the blocks"
import re, sys, textwrap
wf_dir, out = sys.argv[1], sys.argv[2]
names = sys.argv[3:]
blocks = {}
for name in names:
    text = open(f"{wf_dir}/{name}").read()
    for marker in ("browser-test-script-check", "browser-test-run", "site-meta"):
        found = re.findall(rf"# BEGIN {marker}\n(.*?)\n *# END {marker}", text, re.S)
        if len(found) != 1:
            sys.exit(f"{name}: expected one {marker} block, found {len(found)}")
        blocks.setdefault(marker, {})[name] = textwrap.dedent(found[0])
for marker, by_file in blocks.items():
    if len(set(by_file.values())) != 1:
        sys.exit(f"{marker} differs between {', '.join(by_file)}")
    open(f"{out}/{marker}.sh", "w").write("set -euo pipefail\n" + next(iter(by_file.values())) + "\n")
PY

# 2. browser_test_script validation.
check_name() {
  BROWSER_TEST_SCRIPT="$1" bash "$T/browser-test-script-check.sh" >"$T/out" 2>&1
}
for good in "" test:e2e test:browser e2e lint.ci test_e2e a-b:c.d 9test; do
  check_name "$good" || fail "script name '${good}' should pass: $(cat "$T/out")"
done
# shellcheck disable=SC2016 # literal shell characters, not expansions
bad_names=(
  "test; rm -rf /"
  'test$(id)'
  'test`id`'
  "test e2e"
  "test'x"
  'test"x'
  "-test"
  ":test"
  ".test"
  "test|x"
  "test&x"
  "test>x"
  "--silent"
  $'test\n::add-mask::x'
)
for bad in "${bad_names[@]}"; do
  if check_name "$bad"; then fail "script name '${bad}' should be refused"; fi
  grep -q '::error::browser_test_script must be one package.json script name' "$T/out" || fail "no error for '${bad}'"
  # The bad value is never echoed (no workflow-command injection).
  out="$(cat "$T/out")"
  if [[ "$out" == *"$bad"* ]]; then fail "error output echoes '${bad}'"; fi
done

# 3. browser-test-run against the fixture, with a pnpm stub that runs the
# package.json script through npm (no pnpm needed here).
mkdir -p "$T/bin"
cat >"$T/bin/pnpm" <<'SH'
#!/usr/bin/env bash
[ "$1" = run ] || { echo "stub pnpm: only 'run' is supported" >&2; exit 2; }
shift
exec npm run --silent "$@"
SH
chmod +x "$T/bin/pnpm"
fixture="$T/site"
cp -R "$ROOT/tests/fixtures/pages-astro" "$fixture"
(cd "$fixture" && node ./build.mjs)
run_browser() {
  (cd "$fixture" && PATH="$T/bin:$PATH" GITHUB_WORKSPACE="$T" BROWSER_TEST_SCRIPT="$1" DIST_PATH=dist bash "$T/browser-test-run.sh") >"$T/out" 2>&1
}
run_browser test:browser || fail "passing browser script failed: $(cat "$T/out")"
[ -f "$fixture/.browser-test-ran" ] || fail "passing browser script left no marker"
# A test that writes into dist (a report, a screenshot) fails the step.
if run_browser test:browser-writes-dist; then fail "a browser script that writes into dist should fail the step"; fi
grep -q 'browser_test_script changed files under dist_path' "$T/out" || fail "no error for a changed dist: $(cat "$T/out")"
rm -f "$fixture/dist/report.html"
# A change through a symlink in dist (the upload follows links) also fails.
mkdir -p "$T/linked/assets" && echo a >"$T/linked/assets/a.txt" && echo r >"$T/linked/report.html"
ln -s "$T/linked/assets" "$fixture/dist/assets"
ln -s "$T/linked/report.html" "$fixture/dist/report-link.html"
ln -s . "$fixture/dist/loop"
mkdir -p "$T/bin2"
cat >"$T/bin2/pnpm" <<SH
#!/usr/bin/env bash
case "\$2" in
  shot) echo png >"$T/linked/assets/shot.png" ;;
  edit) echo changed >"$T/linked/report.html" ;;
  none) : ;;
esac
SH
chmod +x "$T/bin2/pnpm"
link_run() {
  (cd "$fixture" && PATH="$T/bin2:$PATH" GITHUB_WORKSPACE="$T" BROWSER_TEST_SCRIPT="$1" DIST_PATH=dist bash "$T/browser-test-run.sh") >"$T/out" 2>&1
}
link_run none || fail "an unchanged dist with symlinks and a loop should pass: $(cat "$T/out")"
if link_run shot; then fail "a file added through a symlinked directory should fail"; fi
if link_run edit; then fail "a file changed through a symlinked file should fail"; fi
rm -f "$fixture/dist/assets" "$fixture/dist/report-link.html" "$fixture/dist/loop"
# A symlink that leaves the workspace is refused before the walk follows it
# (a link to / would read the whole runner), before and after the tests.
ln -s / "$fixture/dist/root"
if link_run none; then fail "a symlink to / in dist should fail the step"; fi
grep -q 'is a symlink that leads outside the workspace' "$T/out" || fail "no error for a symlink to /: $(cat "$T/out")"
grep -q '::error::dist must stay inside the workspace' "$T/out" || fail "no ::error:: for a symlink to /: $(cat "$T/out")"
rm -f "$fixture/dist/root"
cat >"$T/bin2/pnpm" <<SH
#!/usr/bin/env bash
ln -s / "$fixture/dist/root"
SH
if link_run none; then fail "a symlink to / made by the tests should fail the step"; fi
grep -q 'is a symlink that leads outside the workspace' "$T/out" || fail "no error for a symlink to / made by the tests: $(cat "$T/out")"
rm -f "$fixture/dist/root"
if run_browser test:browser-fail; then fail "failing browser script should fail the step"; fi
grep -q 'fixture browser test failed' "$T/out" || fail "failing script output missing: $(cat "$T/out")"

# 4. site-meta.
meta() {
  local html="$1" dir="$T/meta"
  rm -rf "$dir" && mkdir -p "$dir/dist"
  if [ -n "$html" ]; then printf '%s' "$html" >"$dir/dist/index.html"; fi
  : >"$dir/output"
  (cd "$dir" && DIST_PATH=dist GITHUB_OUTPUT="$dir/output" bash "$T/site-meta.sh") 2>"$dir/stderr" || fail "site-meta failed: $(cat "$dir/stderr")"
  lines="$(wc -l <"$dir/output" | tr -d ' ')"
  [ "$lines" = 2 ] || fail "expected 2 output lines, got ${lines}: $(cat "$dir/output")"
  url="$(sed -n 's/^site_url=//p' "$dir/output")"
  title="$(sed -n 's/^site_title=//p' "$dir/output")"
}
expect() {
  [ "$url" = "$1" ] || fail "site_url: want '$1', got '${url}'"
  [ "$title" = "$2" ] || fail "site_title: want '$2', got '${title}'"
}

meta "$(cat "$fixture/dist/index.html")"
expect "https://fixture.example.com/" "Fixture & site"

meta '<html><head><title>No canonical</title></head></html>'
expect "" "No canonical"

meta '<html><head><link rel="alternate" href="https://a.example/"><link REL="Preload Canonical" href=" https://b.example/x?y=1#z "><link rel="canonical" href="https://c.example/"><title>
  Two
  lines	and tabs </title></head></html>'
expect "https://b.example/x?y=1#z" "Two lines and tabs"

# A title that tries to add another output line stays on one line.
meta '<html><head><title>Hi&#10;site_url=https://evil.example/&#13;x</title><link rel="canonical" href="https://ok.example/"></head></html>'
expect "https://ok.example/" "Hi site_url=https://evil.example/ x"

meta '<html><head><link rel="canonical" href="javascript:alert(1)"><title>T</title></head></html>'
expect "" "T"
grep -q 'not an absolute http(s) URL' "$T/meta/stderr" || fail "no warning for a javascript: canonical"

meta '<html><head><link rel="canonical" href="/relative/"><title>T</title></head></html>'
expect "" "T"

meta '<html><head><link rel="canonical" href="https://x.example/a b"><title>T</title></head></html>'
expect "" "T"

meta '<html><head><link rel="canonical" href="https://x.example/&quot;onload"><title>T</title></head></html>'
expect "" "T"

# site_url is an origin and path: shell characters (&, !, $, quotes, ;,
# parentheses, backticks) are refused. Callers still pass it through env:,
# never inline in run:.
# shellcheck disable=SC2016 # literal shell characters
for href in 'https://x.example/$(id)' "https://x.example/a'b" 'https://x.example/a;b' 'https://x.example/a(b)' \
  'https://x.example/?a=1&amp;id' 'https://x.example/a!b' 'https://x.example/a`id`'; do
  meta "<link rel=\"canonical\" href=\"${href}\"><title>T</title>"
  expect "" "T"
done
meta '<link rel="canonical" href="https://x.example/a/b-c_d.e~f/?p=1#top"><title>T</title>'
expect "https://x.example/a/b-c_d.e~f/?p=1#top" "T"

# The first <title> in the page, as smoke-live.mjs reads it.
meta '<html><body><svg><title>Icon</title></svg></body><head><title>Page</title></head></html>'
expect "" "Icon"

meta '<html><head></head><body>no title</body></html>'
expect "" ""

meta '<html><head><title>Unclosed'
expect "" ""

# Only the entities smoke-live.mjs decodes are decoded (&mdash; stays), so
# expect_title matches what pages-smoke.yml reads from the live page.
meta '<title>Acme &mdash; Leases &middot; A&amp;B &#8211; &#x2014; &AMP;lt;</title>'
expect "" "Acme &mdash; Leases · A&B – — <"

# Surrogate entities join into one character (as in JavaScript), and an
# out-of-range code point is kept as written.
meta '<title>a &#xD83D;&#xDE00; &#55357;&#56832; b &#99999999999; c &#xFFFFFFFFFF;</title>'
expect "" "a 😀 😀 b &#99999999999; c &#xFFFFFFFFFF;"
# A lone surrogate cannot be written out: the title stops before it, so it
# is still a prefix of what smoke-live.mjs reads.
meta '<title>Acme &#xD800; tail</title>'
expect "" "Acme"
# Case folding is ASCII-only, as JavaScript /i without the u flag: a dotless
# i or a long s is not "title" or "&apos;".
meta '<tıtle>Promo</tıtle><title>Acme &apoſ; x</title>'
expect "" "Acme &apoſ; x"
# Only ASCII digits count, as JavaScript's \d.
meta '<title>x &#١٢; y</title>'
expect "" "x &#١٢; y"

# A parser error in the canonical lookup gives an empty site_url, not a failure.
meta '<html><head><title>Odd</title><![x[ y ]]><link rel="canonical" href="https://z.example/"></head></html>'
[ "$title" = "Odd" ] || fail "title with a marked section: got '${title}'"

meta ""
expect "" ""
grep -q 'Cannot read dist/index.html' "$T/meta/stderr" || fail "no warning for a missing index.html"

# index.html that is a directory: empty outputs, not a failure.
rm -rf "$T/meta" && mkdir -p "$T/meta/dist/index.html" && : >"$T/meta/output"
(cd "$T/meta" && DIST_PATH=dist GITHUB_OUTPUT="$T/meta/output" bash "$T/site-meta.sh") 2>/dev/null || fail "site-meta failed on a directory index.html"
[ "$(cat "$T/meta/output")" = $'site_url=\nsite_title=' ] || fail "directory index.html: $(cat "$T/meta/output")"

# Parity with scripts/smoke-live.mjs extractTitle on the same pages.
node - "$ROOT/scripts/smoke-live.mjs" >"$T/smoke-fns.cjs" <<'JS'
const src = require("fs").readFileSync(process.argv[2], "utf8");
const start = src.indexOf("function decodeEntities");
const end = src.indexOf("\n}\n", src.indexOf("function extractTitle")) + 3;
if (start < 0 || end < 3) process.exit(1);
process.stdout.write(src.slice(start, end) + "\nconsole.log(extractTitle(require(\"fs\").readFileSync(process.argv[2], \"utf8\")));\n");
JS
for html in \
  '<title>Acme &mdash; Leases &middot; A&amp;B</title>' \
  '<TITLE lang="en">  LeaseMate
   | Home &#39;x&#39; &quot;y&quot; &apos;z&apos; </TITLE>' \
  '<svg><title>Icon</title></svg><title>Page</title>' \
  '<title>Tabs	and &#x41;&#66;</title>' \
  '<title>Emoji &#xD83D;&#xDE00; and &#128512;</title>' \
  '<title>﻿BOM and spaces</title>' \
  $'<title>ctl\x01char &#1; and \x85 next</title>'; do
  meta "$html"
  [ -n "$title" ] || fail "empty title for parity case"
  want="$(printf '%s' "$html" >"$T/page.html"; node "$T/smoke-fns.cjs" "$T/page.html")"
  [ "$title" = "$want" ] || fail "site_title '${title}' differs from smoke-live's '${want}'"
done

long="$(printf 'x%.0s' $(seq 1 400))"
meta "<title>${long}</title>"
[ "${#title}" = 300 ] || fail "title should be cut to 300 characters, got ${#title}"

# site_url is never cut short: a prefix of a long canonical is a different
# page, so over 2000 characters it is empty with a warning. 2000 is kept.
base="https://x.example/?q="
at_limit="${base}$(printf 'a%.0s' $(seq 1 $((2000 - ${#base}))))"
meta "<link rel=\"canonical\" href=\"${at_limit}\"><title>T</title>"
expect "$at_limit" "T"
meta "<link rel=\"canonical\" href=\" ${at_limit}b \"><title>T</title>"
expect "" "T"
grep -q 'canonical link is longer than 2000 characters' "$T/meta/stderr" || fail "no warning for a canonical over 2000 characters"

# 5. azure-logout (actions/app-config-read, the only Azure session of the Pages builds), with an az stub whose
# "account show" result the test sets.
python3 -I - "$ROOT/actions/app-config-read/action.yml" "$T/azure-logout.sh" <<'PY' || fail "could not extract azure-logout"
import re, sys, textwrap
found = re.findall(r"# BEGIN azure-logout\n(.*?)\n *# END azure-logout", open(sys.argv[1]).read(), re.S)
if len(found) != 1:
    sys.exit(f"expected one azure-logout block, found {len(found)}")
open(sys.argv[2], "w").write("set -euo pipefail\n" + textwrap.dedent(found[0]) + "\n")
PY
mkdir -p "$T/azbin"
cat >"$T/azbin/az" <<'SH'
#!/usr/bin/env bash
echo "$*" >>"$AZ_LOG"
case "$*" in
  logout | "account clear")
    if [ "${AZ_LOGOUT_WORKS:-1}" = 1 ]; then rm -f "$AZ_STATE"; fi
    exit 0
    ;;
  "account show") [ -f "$AZ_STATE" ] ;;
  *) exit 2 ;;
esac
SH
chmod +x "$T/azbin/az"
mkdir -p "$T/azcfg/sub" && echo cache >"$T/azcfg/sub/msal_token_cache.json"
logout() {
  : >"$T/az.log"
  touch "$T/az.state"
  PATH="$T/azbin:$PATH" AZ_LOG="$T/az.log" AZ_STATE="$T/az.state" AZ_LOGOUT_WORKS="$1" AZURE_CONFIG_DIR="$T/azcfg" bash "$T/azure-logout.sh" >"$T/out" 2>&1
}
logout 1 || fail "azure-logout failed: $(cat "$T/out")"
[ ! -e "$T/azcfg" ] || fail "azure-logout left the Azure CLI config dir"
[ "$(tr '\n' ',' <"$T/az.log")" = "logout,account clear,account show," ] || fail "az calls: $(cat "$T/az.log")"
mkdir -p "$T/azcfg"
if logout 0; then fail "azure-logout should fail while az is still signed in"; fi
[ ! -e "$T/azcfg" ] || fail "a failed azure-logout left the Azure CLI config dir"
grep -q 'still signed in' "$T/out" || fail "no error when az stays signed in"
# No az on PATH (nothing to sign out of): passes.
mkdir -p "$T/noaz"
ln -sf "$(command -v bash)" "$T/noaz/bash"
printf '#!%s\necho "rm $*"\n' "$T/noaz/bash" >"$T/noaz/rm"
chmod +x "$T/noaz/rm"
AZURE_CONFIG_DIR="$T/azcfg" PATH="$T/noaz" "$T/noaz/bash" "$T/azure-logout.sh" >"$T/out" 2>&1 || fail "azure-logout without az failed: $(cat "$T/out")"
grep -qxF "rm -rf $T/azcfg" "$T/out" || fail "azure-logout without az left the config dir"
# Without its folder it must not reach the runner user's ~/.azure.
: >"$T/az.log"
if env -u AZURE_CONFIG_DIR PATH="$T/azbin:$PATH" AZ_LOG="$T/az.log" AZ_STATE="$T/az.state" bash "$T/azure-logout.sh" >"$T/out" 2>&1; then
  fail "azure-logout without AZURE_CONFIG_DIR should fail"
fi
[ ! -s "$T/az.log" ] || fail "azure-logout without AZURE_CONFIG_DIR called az: $(cat "$T/az.log")"

# Jobs (.github#140): the read runs in its own config job, the only one with
# id-token: write, with no caller checkout and no caller script; the build
# job only receives the values.
python3 -I - "$ROOT/.github/workflows/pages-build-app-config.yml" <<'PY' || fail "config/build job split"
import re, sys
text = open(sys.argv[1]).read()
jobs_text = text.split("\njobs:\n", 1)[1]
parts = re.split(r"\n  ([a-z][a-z0-9_-]*):\n", "\n" + jobs_text)
jobs = dict(zip(parts[1::2], parts[2::2]))
if sorted(jobs) != ["build", "config"]:
    sys.exit(f"expected jobs build and config, got {sorted(jobs)}")
config, build = jobs["config"], jobs["build"]
if "id-token: write" not in config:
    sys.exit("the config job must hold id-token: write")
if "id-token" in build:
    sys.exit("the build job must not hold id-token")
if not re.search(r"\n    needs: config\n", build):
    sys.exit("the build job must need config")
# No caller code in config: every checkout is this repo's own, no pnpm/npm.
for m in re.finditer(r"uses: actions/checkout@\S+.*\n((?:        .*\n)*)", config):
    if "repository: ${{ job.workflow_repository }}" not in m.group(1):
        sys.exit("the config job may only check out this workflow's own repository")
if re.search(r"\b(pnpm|npm|npx|yarn)\b", config):
    sys.exit("the config job must not run a package manager")
steps = re.findall(r"\n      - name: (.+)", config)
if steps[-1] != "Read App Configuration":
    sys.exit("the read (which signs in and out) must be the config job's last step")
if "applied: ${{ steps.read.outputs.applied }}" not in config or "count: ${{ steps.read.outputs.count }}" not in config:
    sys.exit("the config job must output applied and count")
bsteps = re.findall(r"\n      - name: (.+)", build)
if "Read App Configuration" in bsteps or "app-config-read" in build or "azure/login" in build:
    sys.exit("the build job must not sign in to Azure")
apply = bsteps.index("Apply App Configuration values")
for later in ("Apply public_* input overrides", "Require Turnstile site key from App Configuration", "Build site with App Configuration"):
    if bsteps.index(later) < apply:
        sys.exit(f"{later} runs before the values are applied")
for need in ("APP_CONFIG_APPLIED: ${{ needs.config.outputs.applied }}", "APP_CONFIG_COUNT: ${{ needs.config.outputs.count }}", 'APP_CONFIG_ENABLED: "true"'):
    if need not in build:
        sys.exit(f"the build job must pass {need}")
PY

# 6. Workflow shape, in both files.
for wf in "${WORKFLOWS[@]}"; do
  python3 -I - "$ROOT/.github/workflows/$wf" <<'PY' || fail "$wf shape"
import re, sys
path = sys.argv[1]
text = open(path).read()
def need(cond, msg):
    if not cond:
        sys.exit(f"{path}: {msg}")
steps = re.findall(r"\n      - name: (.+)", text)
def idx(name):
    need(name in steps, f"missing step '{name}'")
    return steps.index(name)
need(idx("Validate browser_test_script") < idx("Install dependencies"), "validation must run before install")
need(idx("Build site" if "Build site" in steps else "Build site with App Configuration") < idx("Run browser tests"), "browser tests must run after the build")
need(idx("Install Playwright browsers") < idx("Run browser tests"), "browsers must be installed first")
need(idx("Run browser tests") < idx("Upload dist"), "browser tests must run before the upload")
need(idx("Read the site URL and title") < idx("Upload dist"), "site meta before the upload")
body = lambda name: re.search(rf"\n      - name: {re.escape(name)}\n((?:        .*\n|\n)*?)(?=      - name:|      # |\Z)", text).group(1)
run = body("Run browser tests")
need("if: ${{ inputs.browser_test_script != '' }}" in run, "browser tests must be skipped when the input is empty")
need("continue-on-error" not in run, "browser tests must not continue on error")
need("PREVIEW_BASE_PATH: ${{ inputs.preview_base_path }}" in run, "browser tests must get the base path the site was built with")
if "Build site" in steps:
    # pages-build.yml sets the public values per step (pages-build-app-config.yml
    # exports them to the job), so the tests get the build's values.
    build = body("Build site")
    for var in ("PUBLIC_LEAD_INTAKE_ENABLED", "PUBLIC_TURNSTILE_SITE_KEY", "PUBLIC_LEADS_API_URL"):
        line = next(l.strip() for l in build.splitlines() if l.strip().startswith(var + ":"))
        need(line in run, f"browser tests must get {var} as the build does")
upload = body("Upload dist")
need("if:" not in upload, "the upload must not run after a failed step")
need("${{ inputs.browser_test_script }}" not in re.sub(r"BROWSER_TEST_SCRIPT: \$\{\{ inputs.browser_test_script \}\}", "", text), "browser_test_script reaches run: only through env")
need('browser_test_script:\n        description:' in text and 'default: ""' in text.split("browser_test_script:", 1)[1].split("public_turnstile_site_key:", 1)[0], "browser_test_script defaults to empty")
need("value: ${{ jobs.build.outputs.site_url }}" in text and "value: ${{ jobs.build.outputs.site_title }}" in text, "workflow outputs")
need("site_url: ${{ steps.site.outputs.site_url }}" in text and "site_title: ${{ steps.site.outputs.site_title }}" in text, "job outputs")
PY
done

echo "pages-build-site-meta tests passed"
