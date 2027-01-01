#!/usr/bin/env bash
# .github#341: pages-build.yml, pages-build-app-config.yml and
# pages-build-app.yml refuse a symlink in dist (upload-artifact would
# upload its target) and a dist_path that is the workspace root or .git,
# before the upload step.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

for wf in pages-build.yml pages-build-app-config.yml; do
  python3 -I - "$ROOT/.github/workflows/$wf" "$T/$wf.sh" <<'PY' || fail "$wf structure"
import sys, yaml
wf = yaml.safe_load(open(sys.argv[1]))
for job in wf["jobs"].values():
    steps = job.get("steps", [])
    names = [s.get("name") for s in steps]
    if "Upload dist" not in names:
        continue
    i = names.index("Upload dist")
    assert i > 0 and names[i - 1] == "Refuse symlinks in dist", names[i - 1]
    check = steps[i - 1]
    assert check["env"] == {"DIST_PATH": "${{ inputs.dist_path }}"}, check["env"]
    assert "if" not in check, "the check runs on every build"
    # The step runs in the job's working_directory, as the upload's path.
    assert job["defaults"]["run"]["working-directory"] == "${{ inputs.working_directory }}"
    assert steps[i]["with"]["path"] == "${{ inputs.working_directory }}/${{ inputs.dist_path }}"
    run = check["run"]
    assert 'GITHUB_WORKSPACE}/.git' in run, "refuse dist_path that is .git"
    open(sys.argv[2], "w").write(run)
    break
else:
    raise SystemExit("no Upload dist step")
PY
done
cmp -s "$T/pages-build.yml.sh" "$T/pages-build-app-config.yml.sh" || fail "the two workflows' steps differ"

python3 -I - "$ROOT/.github/workflows/pages-build-app.yml" "$T/pages-build-app.yml.sh" <<'PY' || fail "pages-build-app.yml structure"
import sys, yaml
wf = yaml.safe_load(open(sys.argv[1]))
job = wf["jobs"]["build"]
steps = job["steps"]
names = [s.get("name") for s in steps]
assert "Upload build output" in names, names
i = names.index("Upload build output")
assert i > 0 and names[i - 1] == "Refuse symlinks in dist", names[i - 1]
check = steps[i - 1]
assert check["env"] == {
    "WORKING_DIRECTORY": "${{ inputs.working_directory }}",
    "DIST_PATH": "${{ inputs.dist_path }}",
}, check["env"]
assert "if" not in check, "the check runs on every build, including functions: false"
assert steps[i]["with"]["path"] == "${{ inputs.working_directory }}/${{ inputs.dist_path }}"
run = check["run"]
assert 'GITHUB_WORKSPACE}/${WORKING_DIRECTORY}/${DIST_PATH}' in run, run
assert 'GITHUB_WORKSPACE}/.git' in run, "refuse dist_path that is .git"
open(sys.argv[2], "w").write(run)
PY

WS="$T/ws"
run() { # dir dist_path
  (cd "$1" && env -i PATH="$PATH" GITHUB_WORKSPACE="$WS" DIST_PATH="$2" bash "$T/pages-build.yml.sh") >"$T/out" 2>&1
}
run_app() { # working_directory dist_path
  env -i PATH="$PATH" GITHUB_WORKSPACE="$WS" WORKING_DIRECTORY="$1" DIST_PATH="$2" \
    bash "$T/pages-build-app.yml.sh" >"$T/out" 2>&1
}
mkdir -p "$WS/site/dist/assets" "$WS/site/src" "$WS/.git"
echo '<title>x</title>' > "$WS/site/dist/index.html"
run "$WS/site" dist || fail "plain dist must pass: $(cat "$T/out")"
run_app site dist || fail "pages-build-app plain dist must pass: $(cat "$T/out")"
# A symlink that stays in the workspace is refused too, at any depth.
ln -s ../src "$WS/site/dist/src"
if run "$WS/site" dist; then fail "a symlink to the caller's source must be refused"; fi
grep -q '^::error::dist contains a symlink (src)' "$T/out" || fail "symlink error: $(cat "$T/out")"
if run_app site dist; then fail "pages-build-app must refuse a symlink to the caller's source"; fi
grep -q '^::error::dist contains a symlink (src)' "$T/out" || fail "pages-build-app symlink error: $(cat "$T/out")"
rm "$WS/site/dist/src"
ln -s ../../../.git "$WS/site/dist/assets/g"
if run "$WS/site" dist; then fail "a nested symlink to .git must be refused"; fi
grep -q 'assets/g' "$T/out" || fail "nested symlink path: $(cat "$T/out")"
if run_app site dist; then fail "pages-build-app must refuse a nested symlink to .git"; fi
grep -q 'assets/g' "$T/out" || fail "pages-build-app nested symlink path: $(cat "$T/out")"
rm "$WS/site/dist/assets/g"
ln -s "$T/nowhere" "$WS/site/dist/gone"
if run "$WS/site" dist; then fail "a dangling symlink must be refused"; fi
if run_app site dist; then fail "pages-build-app must refuse a dangling symlink"; fi
rm "$WS/site/dist/gone"
# A name with % or a newline cannot break the workflow command.
ln -s x "$WS/site/dist/a%0Ab"
if run "$WS/site" dist; then fail "a symlink named with % must be refused"; fi
grep -q 'a%250Ab' "$T/out" || fail "% must be encoded: $(cat "$T/out")"
if run_app site dist; then fail "pages-build-app must refuse a symlink named with %"; fi
grep -q 'a%250Ab' "$T/out" || fail "pages-build-app % must be encoded: $(cat "$T/out")"
rm "$WS/site/dist/a%0Ab"
# A newline and a carriage return in the name are encoded too.
ln -s x "$WS/site/dist/a"$'\n'"b"$'\r'"c"
if run "$WS/site" dist; then fail "a symlink named with a newline must be refused"; fi
grep -q 'a%0Ab%0Dc' "$T/out" || fail "CR and LF must be encoded: $(cat "$T/out")"
if run_app site dist; then fail "pages-build-app must refuse a symlink named with a newline"; fi
grep -q 'a%0Ab%0Dc' "$T/out" || fail "pages-build-app CR and LF must be encoded: $(cat "$T/out")"
rm "$WS/site/dist/a"$'\n'"b"$'\r'"c"
# The dist folder itself may be a symlink inside the workspace.
mkdir -p "$WS/site/build" && echo x > "$WS/site/build/index.html"
ln -s build "$WS/site/out"
run "$WS/site" out || fail "a symlinked dist folder must pass: $(cat "$T/out")"
run_app site out || fail "pages-build-app a symlinked dist folder must pass: $(cat "$T/out")"
# find must enter a symlinked dist folder (the trailing / in "${DIST_PATH}/"):
# without it, GNU find stops at the link and a link inside is uploaded.
ln -s ../src "$WS/site/build/s"
run "$WS/site" out && fail "a symlink inside a symlinked dist folder must be refused"
grep -q 'symlink (s)' "$T/out" || fail "symlinked dist error: $(cat "$T/out")"
run "$WS/site" out/ && fail "a symlink inside a symlinked dist folder (out/) must be refused"
grep -q 'symlink (s)' "$T/out" || fail "symlinked dist/ error: $(cat "$T/out")"
run_app site out && fail "pages-build-app a symlink inside a symlinked dist folder must be refused"
grep -q 'symlink (s)' "$T/out" || fail "pages-build-app symlinked dist error: $(cat "$T/out")"
run_app site out/ && fail "pages-build-app a symlink inside a symlinked dist folder (out/) must be refused"
rm "$WS/site/build/s"
# dist_path at the workspace root would upload .git.
run "$WS" . && fail "dist_path . at the workspace root must be refused"
grep -q 'workspace root' "$T/out" || fail "workspace root error: $(cat "$T/out")"
run_app . . && fail "pages-build-app dist_path . at the workspace root must be refused"
grep -q 'workspace root' "$T/out" || fail "pages-build-app workspace root error: $(cat "$T/out")"
run "$WS/site" .. && fail "a dist_path that resolves to the workspace root must be refused"
run_app site .. && fail "pages-build-app a dist_path that resolves to the workspace root must be refused"
# The one form upload-artifact accepts (it refuses . and .. segments): a
# symlinked dist_path that resolves to the workspace root (.github#341).
ln -s .. "$WS/site/up"
run "$WS/site" up && fail "a symlinked dist_path that resolves to the workspace root must be refused"
grep -q 'workspace root' "$T/out" || fail "symlinked root error: $(cat "$T/out")"
run "$WS/site" up/ && fail "a symlinked dist_path with a trailing slash must be refused"
run_app site up && fail "pages-build-app a symlinked dist_path that resolves to the workspace root must be refused"
grep -q 'workspace root' "$T/out" || fail "pages-build-app symlinked root error: $(cat "$T/out")"
rm "$WS/site/up"
# A working directory's own "." is fine when it isn't the workspace root.
run "$WS/site/dist" . || fail "dist_path . below the workspace root must pass: $(cat "$T/out")"
run_app site/dist . || fail "pages-build-app dist_path . below the workspace root must pass: $(cat "$T/out")"
# dist_path that is .git itself (from #349 round 3; .github#341 leftover).
run "$WS" .git && fail "dist_path .git must be refused"
grep -q 'resolves to .git' "$T/out" || fail ".git error: $(cat "$T/out")"
run_app . .git && fail "pages-build-app dist_path .git must be refused"
grep -q 'resolves to .git' "$T/out" || fail "pages-build-app .git error: $(cat "$T/out")"
ln -s ../.git "$WS/site/gitlink"
run "$WS/site" gitlink && fail "a dist_path symlink to .git must be refused"
grep -q 'resolves to .git' "$T/out" || fail "symlinked .git error: $(cat "$T/out")"
run_app site gitlink && fail "pages-build-app a dist_path symlink to .git must be refused"
grep -q 'resolves to .git' "$T/out" || fail "pages-build-app symlinked .git error: $(cat "$T/out")"
rm "$WS/site/gitlink"
echo "pages-build-dist-symlinks tests passed"
