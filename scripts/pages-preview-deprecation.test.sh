#!/usr/bin/env bash
# .github#322: @v1's preview paths still work but warn, naming .github#277
# and the v2 removal (.github#283). pages-deploy.yml warns on mode: preview;
# pages-build.yml and pages-build-app-config.yml warn on preview_base_path;
# pages-visual.yml warns on preview_url.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

python3 -I - "$ROOT" "$T" <<'PY' || fail "workflow structure"
import os, sys, yaml
root, tmp = sys.argv[1], sys.argv[2]
wf = yaml.safe_load(open(os.path.join(root, ".github/workflows/pages-deploy.yml")))
steps = [s for j in wf["jobs"].values() for s in j.get("steps", [])]
validate = [s for s in steps if s.get("name") == "Validate mode"]
assert len(validate) == 1, "one Validate mode step"
open(os.path.join(tmp, "validate.sh"), "w").write(validate[0]["run"])
for name in ("pages-build.yml", "pages-build-app-config.yml"):
    w = yaml.safe_load(open(os.path.join(root, ".github/workflows", name)))
    found = []
    for j in w["jobs"].values():
        st = j.get("steps", [])
        if "inputs.preview_base_path" not in yaml.safe_dump(st):
            continue
        warn = [s for s in st if s.get("name") == "Warn that preview_base_path is deprecated"]
        assert len(warn) == 1, (name, "warn step")
        s = warn[0]
        assert st.index(s) == 0, (name, "the warning comes first")
        assert s.get("if") == "${{ inputs.preview_base_path != '' }}", (name, s.get("if"))
        assert s.get("working-directory") == "${{ runner.temp }}", (name, "before the checkout")
        run = s["run"]
        assert run.startswith('echo "::warning title=preview_base_path is deprecated::'), (name, run)
        assert ".github#277" in run and ".github#283" in run, (name, run)
        found.append(name)
    assert found, (name, "a job that uses preview_base_path")
w = yaml.safe_load(open(os.path.join(root, ".github/workflows/pages-visual.yml")))
st = w["jobs"]["capture"]["steps"]
s = st[0]
assert s.get("name") == "Warn that preview_url is deprecated", s.get("name")
assert s.get("if") == "${{ inputs.preview_url != '' }}", s.get("if")
assert s["run"] == "echo \"::warning title=preview_url is deprecated::Deployed pull request previews are retired (.github#277). @v1 still links preview_url in the pull request comment, but v2 removes it (.github#283). Stop passing it; the run's report artifact is linked already.\"", s["run"]
PY

v() {
  # mode preview_action
  : >"$T/out.gh"
  (cd "$T" && GITHUB_REPOSITORY=org/site GITHUB_OUTPUT="$T/out.gh" MODE="$1" PREVIEW_ACTION="$2" \
    PAGES_BASE_URL=https://example.test REPOSITORY="" PREVIEW_UMBRELLA=pr-preview bash "$T/validate.sh") >"$T/out" 2>&1
}
v preview deploy || fail "mode: preview must still pass: $(cat "$T/out")"
grep -qxF '::warning title=mode: preview is deprecated::Deployed pull request previews are retired (.github#277). @v1 still runs mode: preview (deploy or remove), but v2 removes it (.github#283). Build on pull requests and deploy only from the default branch.' "$T/out" || fail "mode: preview must print the full warning: $(cat "$T/out")"
v preview remove || fail "preview remove must still pass: $(cat "$T/out")"
grep -qxF '::warning title=mode: preview is deprecated::Deployed pull request previews are retired (.github#277). @v1 still runs mode: preview (deploy or remove), but v2 removes it (.github#283). Build on pull requests and deploy only from the default branch.' "$T/out" || fail "preview remove must print the same warning"
v production deploy || fail "production must pass: $(cat "$T/out")"
if grep -q '::warning' "$T/out"; then fail "production must not warn: $(cat "$T/out")"; fi
echo "pages-preview-deprecation tests passed"
