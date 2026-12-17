#!/usr/bin/env bash
# shellcheck source=scripts/workspace-path.sh disable=SC1090
# Tests scripts/workspace-path.sh and the inline "Validate workspace paths"
# step in the Pages workflows against the same cases (#30).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/workspace-path.sh"
WORKFLOWS=(pages-build.yml pages-build-app-config.yml pages-deploy.yml)
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
WS="$TMP/workspace"
mkdir -p "$WS/apps/site/dist" "$WS/dist" "$TMP/outside"
ln -s "$TMP/outside" "$WS/escape"
ln -s "$WS/dist" "$WS/inside-link"

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

# Pairs of working_directory and dist_path. Good ones stay inside $WS.
GOOD=(
  ". dist"
  "apps/site dist"
  "apps/site ."
  "./apps/site/ ./dist"
  "not-yet-created out"
  "inside-link ."
  "apps/site ../dist"
  "apps/../apps/site dist"
  "WS/apps/site dist"
  "WS/ dist"
  "packages/@acme/site+x dist"
)
# An absolute working_directory under a workspace path with a space: only the
# part below the workspace is character-checked.
SPACED="$TMP/runner work/_work/site"
mkdir -p "$SPACED/apps/web"
BAD=(
  "/ dist|outside the workspace"
  "/tmp dist|outside the workspace"
  ". /etc|absolute"
  ".. dist|outside the workspace"
  "apps/../.. dist|outside the workspace"
  ". ../dist|outside the workspace"
  "apps/site ../../..|outside the workspace"
  "escape .|outside the workspace"
  ". escape|outside the workspace"
  "' ' dist|may only contain"
  "'\$HOME' dist|may only contain"
  "'a;b' dist|may only contain"
  "\"\" dist|is empty"
  ". \"\"|is empty"
)

split_pair() {
  # Prints working_directory and dist_path for a case, honouring '' and "".
  eval "set -- $1"
  local wd="${1-}"
  # "WS/..." stands for an absolute path inside the test workspace.
  case "$wd" in WS/*) wd="${WS}/${wd#WS/}" ;; esac
  printf '%s\n%s\n' "$wd" "${2-}"
}

run_script() {
  local wd="$1" dist="$2"
  # Same calls as the Pages workflows: dist_path is relative to working_directory.
  # shellcheck source=scripts/workspace-path.sh
  (cd "$WS" && source "$SCRIPT" \
    && check_workspace_path working_directory "$wd" "$WS" \
    && check_relative_path dist_path "$dist" \
    && check_workspace_path dist_path "${wd}/${dist}" "$WS")
}

# Extract the inline step so the copy that ships is the copy under test.
extract_step() {
  python3 - "$1" "${2:-Validate workspace paths}" <<'PY'
import sys
import yaml

with open(sys.argv[1], encoding="utf-8") as handle:
    doc = yaml.safe_load(handle)
found = []
for job in doc["jobs"].values():
    for step in job.get("steps", []):
        if step.get("name") == sys.argv[2]:
            found.append(step["run"])
if len(found) != 1:
    sys.exit(f"expected one '{sys.argv[2]}' step in {sys.argv[1]}, found {len(found)}")
sys.stdout.write(found[0])
PY
}

run_inline() {
  local file="$1" wd="$2" dist="$3"
  # In a job GITHUB_WORKSPACE is the checkout; here it is the test workspace.
  (cd "$WS" && GITHUB_WORKSPACE="$WS" WORKING_DIRECTORY="$wd" DIST_PATH="$dist" bash "$file")
}

check_all() {
  local label="$1" runner="$2" extra="${3:-}"
  local entry pair want wd dist out code
  local cmd=("$runner")
  if [ -n "$extra" ]; then
    cmd+=("$extra")
  fi
  for pair in "${GOOD[@]}"; do
    { IFS= read -r wd; IFS= read -r dist; } < <(split_pair "$pair")
    if ! out="$("${cmd[@]}" "$wd" "$dist" 2>&1)"; then
      fail "${label}: expected wd='${wd}' dist='${dist}' to pass: ${out}"
    fi
  done
  for entry in "${BAD[@]}"; do
    pair="${entry%%|*}"
    want="${entry#*|}"
    { IFS= read -r wd; IFS= read -r dist; } < <(split_pair "$pair")
    set +e
    out="$("${cmd[@]}" "$wd" "$dist" 2>&1)"
    code=$?
    set -e
    [ "$code" -ne 0 ] || fail "${label}: expected wd='${wd}' dist='${dist}' to fail"
    grep -F -q -- "$want" <<<"$out" || fail "${label}: wd='${wd}' dist='${dist}' error should mention '${want}', got: ${out}"
  done
  echo "OK ${label}"
}

check_all "scripts/workspace-path.sh" run_script

first=""
for wf in "${WORKFLOWS[@]}"; do
  step_file="$TMP/${wf}.sh"
  extract_step "$ROOT/.github/workflows/$wf" >"$step_file" || fail "could not extract step from ${wf}"
  if [ -z "$first" ]; then
    first="$step_file"
  else
    cmp -s "$first" "$step_file" || fail "${wf}: 'Validate workspace paths' differs from ${WORKFLOWS[0]}"
  fi
  check_all "${wf} inline step" run_inline "$step_file"
done

# After the build, dist must still resolve inside the workspace: a build that
# turns dist into a symlink to somewhere else is refused before upload/deploy.
mkdir -p "$WS/site/dist" "$WS/site2"
ln -s "$TMP/outside" "$WS/site2/dist"
for wf in "${WORKFLOWS[@]}"; do
  step_file="$TMP/${wf}.nojekyll.sh"
  extract_step "$ROOT/.github/workflows/$wf" "Ensure .nojekyll for GitHub Pages" >"$step_file" \
    || fail "could not extract .nojekyll step from ${wf}"
  # Build workflows run this step in working_directory with DIST_PATH=dist;
  # pages-deploy runs it from the workspace with DIST_PATH=<wd>/<dist>.
  if [ "$wf" = pages-deploy.yml ]; then
    good_dir="$WS"; good_dist=site/dist
    bad_dir="$WS"; bad_dist=site2/dist
  else
    good_dir="$WS/site"; good_dist=dist
    bad_dir="$WS/site2"; bad_dist=dist
  fi
  (cd "$good_dir" && GITHUB_WORKSPACE="$WS" DIST_PATH="$good_dist" bash "$step_file") >/dev/null 2>&1 \
    || fail "${wf}: .nojekyll step refused a dist inside the workspace"
  [ -f "$WS/site/dist/.nojekyll" ] || fail "${wf}: .nojekyll not written"
  rm -f "$WS/site/dist/.nojekyll"
  if out="$(cd "$bad_dir" && GITHUB_WORKSPACE="$WS" DIST_PATH="$bad_dist" bash "$step_file" 2>&1)"; then
    fail "${wf}: .nojekyll step accepted a dist symlinked outside the workspace"
  fi
  grep -F -q "outside the workspace" <<<"$out" || fail "${wf}: unexpected .nojekyll error: ${out}"
  [ ! -e "$TMP/outside/.nojekyll" ] || fail "${wf}: wrote .nojekyll outside the workspace"
  # A symlink inside dist that leads outside is refused too.
  ln -s "$TMP/outside" "$WS/site/dist/leak"
  if out="$(cd "$good_dir" && GITHUB_WORKSPACE="$WS" DIST_PATH="$good_dist" bash "$step_file" 2>&1)"; then
    fail "${wf}: .nojekyll step accepted a symlink inside dist that leads outside"
  fi
  grep -F -q "leads outside the workspace" <<<"$out" || fail "${wf}: unexpected symlink error: ${out}"
  rm -f "$WS/site/dist/leak" "$WS/site/dist/.nojekyll"
  ln -s "$WS/site" "$WS/site/dist/inside-link"
  (cd "$good_dir" && GITHUB_WORKSPACE="$WS" DIST_PATH="$good_dist" bash "$step_file") >/dev/null 2>&1 \
    || fail "${wf}: .nojekyll step refused a symlink inside dist that stays inside"
  rm -f "$WS/site/dist/inside-link" "$WS/site/dist/.nojekyll"
  # A symlinked directory that stays inside is walked: an outside link
  # hidden behind it is still found.
  mkdir -p "$WS/vendor/pkg"
  ln -s "$TMP/outside" "$WS/vendor/pkg/secret"
  ln -s "$WS/vendor" "$WS/site/dist/assets"
  if out="$(cd "$good_dir" && GITHUB_WORKSPACE="$WS" DIST_PATH="$good_dist" bash "$step_file" 2>&1)"; then
    fail "${wf}: .nojekyll step missed an outside link behind a symlinked directory"
  fi
  grep -F -q "leads outside the workspace" <<<"$out" || fail "${wf}: unexpected nested symlink error: ${out}"
  rm -rf "$WS/site/dist/assets" "$WS/vendor" "$WS/site/dist/.nojekyll"
  # A symlink loop inside the workspace does not hang the walk.
  ln -s "$WS/site/dist" "$WS/site/dist/loop"
  (cd "$good_dir" && GITHUB_WORKSPACE="$WS" DIST_PATH="$good_dist" timeout 20 bash "$step_file") >/dev/null 2>&1 \
    || fail "${wf}: .nojekyll step failed on a symlink loop inside dist"
  rm -f "$WS/site/dist/loop" "$WS/site/dist/.nojekyll"
  if [ "$wf" = pages-deploy.yml ]; then
    # A dist that does not exist yet is created, as before (mkdir -p).
    (cd "$WS" && GITHUB_WORKSPACE="$WS" DIST_PATH="site/new-dist" bash "$step_file") >/dev/null 2>&1 \
      || fail "${wf}: .nojekyll step refused a dist that does not exist yet"
    [ -f "$WS/site/new-dist/.nojekyll" ] || fail "${wf}: missing dist was not created"
    rm -rf "$WS/site/new-dist"
    # pages-deploy with an absolute working_directory inside the workspace:
    # DIST_PATH is then absolute and must be checked as is.
    ln -s "$TMP/outside" "$WS/site/dist/leak"
    if out="$(cd "$WS" && GITHUB_WORKSPACE="$WS" DIST_PATH="$WS/site/dist" bash "$step_file" 2>&1)"; then
      fail "${wf}: absolute DIST_PATH skipped the symlink check"
    fi
    grep -F -q "leads outside the workspace" <<<"$out" || fail "${wf}: unexpected absolute-path error: ${out}"
    rm -f "$WS/site/dist/leak" "$WS/site/dist/.nojekyll"
  fi
  echo "OK ${wf} .nojekyll step refuses a dist outside the workspace"
done

# The inline copies must be the helper's functions, not just equal to each
# other, so a fix in scripts/workspace-path.sh cannot leave them behind.
python3 - "$SCRIPT" "$first" <<'PY' || fail "inline 'Validate workspace paths' differs from scripts/workspace-path.sh"
import sys
script = open(sys.argv[1], encoding="utf-8").read()
start = script.index("check_path_chars() {")
end = script.index('\nif [ "${BASH_SOURCE[0]}"')
funcs = script[start:end].rstrip("\n")
inline = open(sys.argv[2], encoding="utf-8").read()
sys.exit(0 if funcs in inline else 1)
PY
echo "OK inline copies match scripts/workspace-path.sh"

(cd "$SPACED" && source "$SCRIPT" && check_workspace_path working_directory "$SPACED/apps/web" "$SPACED") \
  || fail "absolute path under a workspace with a space was refused"
if (cd "$SPACED" && source "$SCRIPT" && check_workspace_path working_directory "$SPACED/apps/w eb" "$SPACED") 2>/dev/null; then
  fail "a space below the workspace was accepted"
fi
echo "OK absolute working_directory under an unusual workspace path"

# app-verify re-checks dockerfile and context inline before the image build.
python3 - "$ROOT/.github/workflows/app-verify.yml" "$TMP/app-verify-recheck.py" <<'PY' || fail "could not extract the app-verify re-check"
import re, sys, yaml
doc = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))
runs = [st["run"] for job in doc["jobs"].values() for st in job.get("steps", [])
        if str(st.get("name", "")).startswith("Arm64 image smoke")]
codes = {re.search(r"python3 -I -c '\n(.*?)\n' ", r, re.S).group(1) for r in runs}
if len(runs) != 4 or len(codes) != 1:
    sys.exit(f"expected four identical app-verify re-checks, got {len(runs)} steps / {len(codes)} variants")
open(sys.argv[2], "w", encoding="utf-8").write(codes.pop())
PY
python3 -I "$TMP/app-verify-recheck.py" "$WS" apps/site/Dockerfile apps/site \
  || fail "app-verify re-check refused paths inside the workspace"
for bad in "escape/Dockerfile apps/site" "apps/site/Dockerfile escape" "/etc/passwd apps/site"; do
  read -r df ctx <<<"$bad"
  if python3 -I "$TMP/app-verify-recheck.py" "$WS" "$df" "$ctx" 2>/dev/null; then
    fail "app-verify re-check accepted dockerfile=${df} context=${ctx}"
  fi
done
echo "OK app-verify re-check"

# CLI use checks each value from the workspace root.
(cd "$WS" && GITHUB_WORKSPACE="$WS" bash "$SCRIPT" working_directory apps/site dist_path dist) >/dev/null \
  || fail "CLI rejected good paths"
if (cd "$WS" && GITHUB_WORKSPACE="$WS" bash "$SCRIPT" working_directory ../x) >/dev/null 2>&1; then
  fail "CLI accepted ../x"
fi
echo "OK CLI"

# Sourced use (app-verify-guard.sh, setup-pnpm-node) with an explicit base.
# shellcheck source=scripts/workspace-path.sh
(source "$SCRIPT" && check_workspace_path node_version_file "apps/site/.nvmrc" "$WS") \
  || fail "sourced check rejected a good path"
# shellcheck source=scripts/workspace-path.sh
(source "$SCRIPT" && check_workspace_path node_version_file "apps/site/../../.nvmrc" "$WS") \
  || fail "sourced check rejected a root .nvmrc reached from a package dir"
# shellcheck source=scripts/workspace-path.sh
if (source "$SCRIPT" && check_workspace_path node_version_file "../../etc/passwd" "$WS") 2>/dev/null; then
  fail "sourced check accepted ../../etc/passwd"
fi
echo "OK sourced check_workspace_path"

echo "workspace-path: all cases passed"
