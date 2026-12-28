#!/usr/bin/env bash
# Tests the inline input checks of pages-deploy.yml (BEGIN/END
# pages-deploy-inputs): the App token repository (.github#92) and the
# preview folder (.github#94).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WF="$ROOT/.github/workflows/pages-deploy.yml"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

python3 -I - "$WF" "$T/inputs.sh" <<'PY' || fail "could not extract pages-deploy-inputs"
import re, sys, textwrap
found = re.findall(r"# BEGIN pages-deploy-inputs\n(.*?)\n *# END pages-deploy-inputs", open(sys.argv[1]).read(), re.S)
if len(found) != 1:
    sys.exit(f"expected one pages-deploy-inputs block, found {len(found)}")
open(sys.argv[2], "w").write("set -euo pipefail\n" + textwrap.dedent(found[0]) + "\n")
PY

run() {
  # repository preview_umbrella [GITHUB_REPOSITORY] (MODE from the caller, default preview)
  : >"$T/gh-output"
  MODE="${MODE-preview}" GITHUB_REPOSITORY="${3-acme/site}" GITHUB_OUTPUT="$T/gh-output" REPOSITORY="$1" PREVIEW_UMBRELLA="$2" \
    bash "$T/inputs.sh" >"$T/out" 2>&1
}

run "" pr-preview || fail "defaults should pass: $(cat "$T/out")"
grep -qx "repo_name=site" "$T/gh-output" || fail "repo_name must be the caller's own name: $(cat "$T/gh-output")"
run site pr-preview || fail "the caller's own name should pass: $(cat "$T/out")"
grep -qx "repo_name=site" "$T/gh-output" || fail "repo_name with the own name"

# #92: one name, and only the caller's own.
for bad in 'site,other' 'site other' 'acme/site' 'other' 'site
other' '*'; do
  if run "$bad" pr-preview; then fail "repository '${bad}' should fail"; fi
  grep -q 'repository must be' "$T/out" || fail "no repository error for '${bad}'"
  [ ! -s "$T/gh-output" ] || fail "repo_name written for a refused repository '${bad}'"
done
if run "" pr-preview "acme"; then fail "a GITHUB_REPOSITORY without a name should fail"; fi
if run "" pr-preview ""; then fail "an empty GITHUB_REPOSITORY should fail"; fi

# #94: an empty preview folder fails, and so do a second line, a leading
# / or -, '.' and '..' segments, whitespace, quotes and glob characters.
for bad in '' ' ' '	' '/pr-preview' '-x' ' -x' 'pr-preview ' '../x' 'a/../../b' 'docs/..' '..' '.' './' 'docs/.' '.git' 'a/.git' \
  'pr-preview
other' "pr-preview$(printf '\r')" 'a b' 'x;id' 'pr-preview" --delete-excluded --exclude "x' "a'b" '*' 'pr-[0-9]' 'a?' 'docs/' 'a//b'; do
  if run "" "$bad"; then fail "preview_umbrella '${bad}' should fail"; fi
  grep -q 'preview_umbrella' "$T/out" || fail "no preview_umbrella error for '${bad}'"
done
# Nested umbrellas keep working, in both modes.
MODE=production run "" docs/pr-preview || fail "production with a nested umbrella should pass: $(cat "$T/out")"
# Nested umbrellas keep working for previews.
for good in pr-preview previews _p v1.2 docs/pr-preview a/b/c 'a..b' _x/y.z; do
  run "" "$good" || fail "preview_umbrella '${good}' should pass: $(cat "$T/out")"
done

# Wiring: the token is minted for the validated name only.
# shellcheck disable=SC2016 # literal workflow expressions
grep -qF 'repositories: ${{ steps.inputs.outputs.repo_name }}' "$WF" || fail "the App token must use the validated repo_name"
grep -qF 'inputs.repository || github.event.repository.name' "$WF" && fail "the App token still takes the raw input"
python3 -I - "$WF" <<'PY' || fail "step order"
import re, sys
text = open(sys.argv[1]).read()
steps = re.findall(r"\n      - name: (.+)", text)
if steps.index("Validate mode") > steps.index("Mint GitHub App token"):
    sys.exit("inputs must be validated before the token is minted")
if "id: inputs" not in text.split("- name: Validate mode", 1)[1].split("- name:", 1)[0]:
    sys.exit("Validate mode needs id: inputs")
PY

# .github#360: production callers are told to move to pages-deploy-production.yml.
python3 -I - "$WF" "$T/warn.sh" <<'PY' || fail "deprecation step"
import sys, yaml
steps = yaml.safe_load(open(sys.argv[1]))["jobs"]["deploy"]["steps"]
first = steps[0]
assert first.get("name") == "Warn that pages-deploy.yml is deprecated", "the deprecation warning must be the first step"
assert first.get("if") == "${{ inputs.mode == 'production' }}", first.get("if")
assert "${{" not in first["run"], "the warning interpolates nothing"
open(sys.argv[2], "w").write(first["run"])
PY
[ "$(bash "$T/warn.sh")" = "::warning::pages-deploy.yml is deprecated (.github#360) and goes in the next major (.github#283). Use pages-deploy-production.yml, which reads the singleton-release App key from Key Vault over OIDC, with no RELEASE_APP_PRIVATE_KEY secret or RELEASE_APP_ID variable." ] || fail "deprecation warning text: $(bash "$T/warn.sh")"

# .github#360: the org starter deploys with pages-deploy-production.yml, from
# main only, with no secret. Its concurrency is pinned (.github#376): one
# group per ref and commit, never cancelling, so a newer push cannot cancel
# a run that is still deploying; no job sets its own, which could cancel. No
# queue key: security-scan.yml's actionlint would fail every repo made from
# it.
python3 -I - "$ROOT/workflow-templates/pages-production.yml" <<'PY' || fail "pages-production starter"
import sys, yaml
text = open(sys.argv[1]).read()
wf = yaml.safe_load(text)
on = wf.get("on", wf.get(True))
assert on["push"] == {"branches": ["main"]}, on["push"]
assert wf.get("concurrency") == {"group": "pages-${{ github.ref }}-${{ github.sha }}", "cancel-in-progress": False}, wf.get("concurrency")
assert not [n for n, j in wf["jobs"].items() if "concurrency" in j], "a starter job sets its own concurrency"
assert "secrets" not in text and "RELEASE_APP" not in text, "the starter passes no secret or release variable"
jobs = wf["jobs"]
assert list(jobs) == ["build", "deploy", "smoke"], list(jobs)
main = "${{ github.ref == 'refs/heads/main' }}"
assert jobs["build"].get("if") == main, jobs["build"].get("if")
d = jobs["deploy"]
assert d["uses"] == "singleton-sd/.github/.github/workflows/pages-deploy-production.yml@v1", d["uses"]
assert d.get("if") == main, d.get("if")
assert d["needs"] == "build", d["needs"]
assert d["permissions"] == {"contents": "read", "id-token": "write"}, d["permissions"]
assert d["with"] == {"artifact_name": jobs["build"]["with"]["artifact_name"]}, d["with"]
sm = jobs["smoke"]
assert sm["needs"] == "deploy" and sm["if"] == "${{ needs.deploy.outputs.skipped != 'true' }}", (sm.get("needs"), sm.get("if"))
assert "pages-deploy.yml" not in text.replace("pages-deploy-production.yml", ""), "the starter must not call the deprecated pages-deploy.yml"
PY

echo "pages-deploy-inputs tests passed"
