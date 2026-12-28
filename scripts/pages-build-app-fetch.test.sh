#!/usr/bin/env bash
# .github#282: pages-build-app.yml's token fetch (BEGIN/END
# pages-build-app-fetch) sees only the caller's lockfile: no .pnpmfile.cjs,
# no package.json, no project .npmrc, and the token goes to
# npm.pkg.github.com only. The install that runs the caller's hooks and
# scripts is offline and gets no token.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

python3 -I - "$ROOT/.github/workflows/pages-build-app.yml" "$T/fetch.sh" "$ROOT/actions/setup-pnpm-node/action.yml" "$ROOT" <<'PY' || fail "pages-build-app.yml fetch steps"
import re, sys, yaml
text = open(sys.argv[1]).read()
wf = yaml.safe_load(text)
steps = wf["jobs"]["build"]["steps"]
names = [s.get("name") for s in steps]
fetch = steps[names.index("Fetch dependencies")]
install = steps[names.index("Run install scripts")]
assert names.index("Fetch dependencies") < names.index("Run install scripts") < names.index("Build"), names
assert "NODE_AUTH_TOKEN" in fetch["env"], "the fetch gets the token"
assert "NODE_AUTH_TOKEN" not in yaml.safe_dump(install), "the install gets no token"
assert install["run"].strip().splitlines()[-1].strip() == 'pnpm install --frozen-lockfile --offline', install["run"]
assert 'echo "npm_config_store_dir=${store}" >> "$GITHUB_ENV"\n# END pages-build-app-fetch' in fetch["run"], "later steps use the fetched store"
# The token is in exactly one step.
holders = [s.get("name") for s in steps if "NODE_AUTH_TOKEN" in yaml.safe_dump(s.get("env", {}))]
assert holders == ["Fetch dependencies"], holders
# Until the fetch, the caller's checkout is sparse: only files read as data.
# The full checkout comes after the fetch and before the install.
checkouts = [(i, st) for i, st in enumerate(steps) if "actions/checkout@" in str(st.get("uses", "")) and "repository" not in st.get("with", {})]
fetch_i = names.index("Fetch dependencies")
first_i, first = checkouts[0]
assert first_i < names.index("Set up pnpm and Node"), "the sparse checkout comes first"
fw = first.get("with", {})
assert str(fw.get("sparse-checkout-cone-mode")).lower() == "false", "non-cone: cone mode would add every root file"
want = ["pnpm-lock.yaml", "pnpm-workspace.yaml", "package.json", ".npmrc", ".nvmrc"]
assert fw.get("sparse-checkout", "").split() == want + [f"!{w}/" for w in want], fw.get("sparse-checkout")
assert [i for i, _ in checkouts] == [first_i, names.index("Check out repository")], checkouts
full_i, full = checkouts[1]
assert fetch_i < full_i < names.index("Run install scripts"), "the full checkout comes after the fetch, before the install"
assert "sparse-checkout" not in full.get("with", {}) and "path" not in full.get("with", {}), "the full checkout turns sparse off in the workspace"
prep = steps[full_i - 1]
assert prep.get("name") == "Prepare the full checkout", prep.get("name")
open(sys.argv[2] + ".prep", "w").write(prep["run"])
chk = steps[full_i + 1]
open(sys.argv[2] + ".check", "w").write(chk["run"])
assert chk.get("name") == "Check the full checkout", chk.get("name")
assert "--unset-all extensions.partialClone" in chk["run"] and "--unset-all remote.origin.promisor" in chk["run"], chk["run"]
sym = steps[first_i + 1]
assert sym.get("name") == "Refuse symlinks on the working directory", sym.get("name")
m2 = re.search(r"# BEGIN pages-build-app-symlinks\n(.*?)\n *# END pages-build-app-symlinks", sym["run"], re.S)
assert m2, "BEGIN/END pages-build-app-symlinks"
open(sys.argv[2] + ".symlinks", "w").write("set -euo pipefail\n" + m2.group(1) + "\n")
for st in (first, full):
    assert str(st.get("with", {}).get("persist-credentials")).lower() == "false", st.get("name")
setup = steps[names.index("Set up pnpm and Node")]
assert setup.get("with", {}).get("cache") == "false", "setup-pnpm-node's cache runs pnpm in the caller's folder before the fetch"
assert names.index("Set up pnpm and Node") < names.index("Fetch dependencies")
# Nothing before the fetch runs caller code (.github#282). pnpm loads
# .pnpmfile.cjs even for --version, yarn 1 runs a .yarnrc yarn-path, and
# python3 without -I imports a json.py from its folder. So every step
# before the fetch, in this job and in setup-pnpm-node with cache "false",
# and every script those steps run:
#   - runs node, npm, npx, pnpm, yarn, corepack or wrangler only in a step
#     with working-directory runner.temp;
#   - runs python3 only with -I.
# setup-node itself runs node, npm and yarn --version in the checkout, so
# each setup-node step sets YARN_IGNORE_PATH.
import os
root = sys.argv[4]
TOOL = re.compile(r"""(^\s*|\$\(|[;&|]\s*)("[^"\s]*/)?(node|npm|npx|pnpm|yarn|corepack|wrangler)\b""", re.M)
PYTHON = re.compile(r"\bpython3?\b(?! -I\b)")
# scripts/NAME, or "$(dirname "$0")/NAME" (sourced helpers).
REF = re.compile(r"(?:scripts/|dirname [^)]*\)/)([A-Za-z0-9_.-]+\.(?:sh|py|mjs))")
def code(text):
    return "\n".join(l for l in text.splitlines() if not l.lstrip().startswith("#"))
def scripts(text, seen):
    for name in REF.findall(code(text)):
        if name in seen or name.endswith(".test.sh"):
            continue
        seen.add(name)
        body = open(os.path.join(root, "scripts", name)).read()
        yield name, body
        if name.endswith(".sh"):
            yield from scripts(body, seen)
def check(where, st):
    run = code(str(st.get("run", "")))
    outside = st.get("working-directory") == "${{ runner.temp }}"
    assert not PYTHON.search(run), f"{where}: python3 without -I"
    if TOOL.search(run):
        assert outside, f"{where}: runs a JS tool in the checkout"
    for name, body in scripts(run, set()):
        assert not PYTHON.search(code(body)), f"{where}: scripts/{name} runs python3 without -I"
        if not name.endswith(".sh"):
            continue
        if TOOL.search(code(body)):
            assert outside, f"{where}: scripts/{name} runs a JS tool in the checkout"
for st in steps[:names.index("Fetch dependencies")]:
    # Blunter than check(): no pnpm or yarn anywhere in this job's run text.
    assert not re.search(r"\b(pnpm|yarn)\b(?![-.\w])", code(str(st.get("run", "")))), st.get("name")
    check(f"build step {st.get('name')}", st)
action = yaml.safe_load(open(sys.argv[3]))
for st in action["runs"]["steps"]:
    if "setup-node@" in str(st.get("uses", "")):
        assert str(st.get("env", {}).get("YARN_IGNORE_PATH")) == "1", f"setup-pnpm-node {st.get('name')}: YARN_IGNORE_PATH"
    if "inputs.cache == 'true'" in str(st.get("if", "")):
        continue
    assert st.get("with", {}).get("cache") != "pnpm", st.get("name")
    check(f"setup-pnpm-node step {st.get('name')}", st)
run = fetch["run"]
assert "pnpm install" not in run and "pnpm run" not in run and "pnpm exec" not in run, "the fetch runs no install"
m = re.search(r"# BEGIN pages-build-app-fetch\n(.*?)\n *# END pages-build-app-fetch", run, re.S)
assert m, "BEGIN/END pages-build-app-fetch block"
assert run.rstrip().endswith('# END pages-build-app-fetch\n# The token is only in this step\'s env. Remove the fetch folder\n# (its .npmrc names the token variable) before caller code runs.\ncd "${GITHUB_WORKSPACE}"\nrm -rf "${RUNNER_TEMP}/pages-build-app-fetch"'), "the fetch removes its folder"
open(sys.argv[2], "w").write("set -euo pipefail\n" + m.group(1) + "\n")
PY

mkdir -p "$T/bin"
cat >"$T/bin/pnpm" <<'SH'
#!/usr/bin/env bash
if [ "$1" = store ]; then echo "$STUB_STORE"; exit 0; fi
{ echo "pwd=$(pwd)"; echo "args=$*"; echo "files=$(ls -A | tr '\n' ' ')"; echo "token=${NODE_AUTH_TOKEN:-}"; } >>"$PNPM_LOG"
SH
chmod +x "$T/bin/pnpm"
run() {
  # working_directory setup-command
  rm -rf "$T/ws" "$T/tmp" "$T/log"; mkdir -p "$T/ws" "$T/tmp"
  : >"$T/genv"
  (cd "$T/ws" && eval "$2" && PATH="$T/bin:$PATH" PNPM_LOG="$T/log" STUB_STORE="$T/tmp/store" NODE_AUTH_TOKEN=tok RUNNER_TEMP="$T/tmp" GITHUB_ENV="$T/genv" \
    WORKING_DIRECTORY="$1" bash "$T/fetch.sh") >"$T/out" 2>&1
}
# shellcheck disable=SC2016 # literal ${NODE_AUTH_TOKEN} in the planted .npmrc
app='mkdir -p app && echo lock > app/pnpm-lock.yaml && echo "{}" > app/package.json && echo "boom" > app/.pnpmfile.cjs && echo "//evil.example/:_authToken=\${NODE_AUTH_TOKEN}" > app/.npmrc'
run app "$app" || fail "fetch should pass: $(cat "$T/out")"
grep -qx "pwd=$T/tmp/pages-build-app-fetch" "$T/log" || fail "the fetch must run in its own empty folder: $(cat "$T/log")"
grep -qx "files=.npmrc pnpm-lock.yaml " "$T/log" || fail "the fetch folder must hold only the lockfile and its own .npmrc: $(cat "$T/log")"
grep -qx "args=fetch --store-dir $T/tmp/store --ignore-scripts --ignore-pnpmfile" "$T/log" || fail "fetch args: $(cat "$T/log")"
grep -qx "token=tok" "$T/log" || fail "the fetch should see the token"
grep -qx "npm_config_store_dir=$T/tmp/store" "$T/genv" || fail "later steps must get the store: $(cat "$T/genv")"
# shellcheck disable=SC2016 # literal ${NODE_AUTH_TOKEN}
[ "$(cat "$T/tmp/pages-build-app-fetch/.npmrc")" = "$(printf '%s\n' '@singleton-sd:registry=https://npm.pkg.github.com/' '//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}')" ] || fail "the fetch .npmrc must send the token to npm.pkg.github.com only"
[ "$(cat "$T/tmp/pages-build-app-fetch/pnpm-lock.yaml")" = lock ] || fail "the caller's lockfile is fetched"
# ./app and app/ work like app.
run ./app/ "$app" || fail "./app/ should pass: $(cat "$T/out")"
# A workspace: the root's lockfile wins over a stale nested one.
run app 'mkdir -p app && echo root > pnpm-lock.yaml && echo "packages: [app]" > pnpm-workspace.yaml && echo stale > app/pnpm-lock.yaml' || fail "workspace: $(cat "$T/out")"
[ "$(cat "$T/tmp/pages-build-app-fetch/pnpm-lock.yaml")" = root ] || fail "the workspace root lockfile must win"
# No workspace: the nearest lockfile.
run app 'mkdir -p app && echo root > pnpm-lock.yaml && echo near > app/pnpm-lock.yaml' || fail "nearest: $(cat "$T/out")"
[ "$(cat "$T/tmp/pages-build-app-fetch/pnpm-lock.yaml")" = near ] || fail "the nearest lockfile must win"
run . 'echo lock > pnpm-lock.yaml' || fail "working_directory . should pass: $(cat "$T/out")"
# Config the fetch cannot see is refused up front.
if run app 'mkdir -p app && echo lock > app/pnpm-lock.yaml && echo "registry=https://mirror.example/" > app/.npmrc'; then fail "a project registry must fail"; fi
grep -q 'fetches only @singleton-sd' "$T/out" || fail "registry error: $(cat "$T/out")"
# A long .npmrc after the registry line is still refused (no SIGPIPE skip).
if run app 'mkdir -p app && echo lock > app/pnpm-lock.yaml && python3 -c "print(\"registry=https://mirror.example/\" + \"\\n# filler\" * 200000)" > app/.npmrc'; then fail "a registry line before a long .npmrc must fail"; fi
if run app 'mkdir -p app && echo lock > pnpm-lock.yaml && echo "@acme:registry = https://npm.acme.example/" > .npmrc'; then fail "a scope registry at the lockfile root must fail"; fi
if run app 'mkdir -p app && echo lock > app/pnpm-lock.yaml && echo "{\"pnpm\":{\"supportedArchitectures\":{}}}" > app/package.json'; then fail "supportedArchitectures must fail"; fi
grep -q 'supportedArchitectures' "$T/out" || fail "supportedArchitectures error"
if run app 'mkdir -p app && echo lock > pnpm-lock.yaml && echo "packages: [app]" > pnpm-workspace.yaml && echo "supportedArchitectures: {}" >> pnpm-workspace.yaml'; then fail "workspace supportedArchitectures must fail"; fi
run app 'mkdir -p app && echo lock > app/pnpm-lock.yaml && printf "%s\n" "@singleton-sd:registry=https://npm.pkg.github.com/" "auto-install-peers=true" > app/.npmrc' || fail "the @singleton-sd registry line is allowed: $(cat "$T/out")"
# A registry line above the lockfile root is outside the project: not checked.
run app 'mkdir -p app && echo lock > app/pnpm-lock.yaml && echo "registry=https://x.example/" > .npmrc' || fail "above the lockfile root is not checked: $(cat "$T/out")"
if run app 'mkdir -p app && echo lock > pnpm-lock.yaml && echo "packages: [app]" > pnpm-workspace.yaml && echo "configDependencies: {}" >> pnpm-workspace.yaml'; then fail "configDependencies must fail"; fi
grep -q 'configDependencies' "$T/out" || fail "configDependencies error"
# apps/x/../../app walks app's real parents, not apps/x's.
run apps/x/../../app 'mkdir -p app apps/x && echo near > app/pnpm-lock.yaml && echo wrong > apps/x/pnpm-lock.yaml && echo "packages: [x]" > apps/x/pnpm-workspace.yaml' || fail "dotdot: $(cat "$T/out")"
[ "$(cat "$T/tmp/pages-build-app-fetch/pnpm-lock.yaml")" = near ] || fail "a .. working_directory must walk its real parents"
if run ../app 'mkdir -p app && echo lock > app/pnpm-lock.yaml'; then fail "a working_directory outside the workspace must fail"; fi
run app 'mkdir -p app && echo lock > app/pnpm-lock.yaml && echo "registry=https://registry.npmjs.org/" > app/.npmrc' || fail "the default registry line is allowed: $(cat "$T/out")"
if run app 'mkdir -p app && echo lock > app/pnpm-lock.yaml && echo "store-dir=.store" > app/.npmrc'; then fail "a project store-dir must fail"; fi
if run app 'mkdir -p app && echo lock > pnpm-lock.yaml && printf "packages: [app]\nstoreDir: .store\n" > pnpm-workspace.yaml'; then fail "storeDir must fail"; fi
if run app 'mkdir -p app && printf "packages:\n  x@1.0.0:\n    resolution: {tarball: file:vendor/x.tgz}\n" > app/pnpm-lock.yaml'; then fail "a file: tarball must fail"; fi
grep -q 'local file: or directory' "$T/out" || fail "file: error: $(cat "$T/out")"
if run app 'mkdir -p app && printf "packages:\n  ui@file:packages/ui:\n    resolution: {directory: packages/ui, type: directory}\n" > app/pnpm-lock.yaml'; then fail "a directory dependency must fail"; fi
# A package named *-directory is an ordinary registry dependency.
run app 'mkdir -p app && printf "snapshots:\n  yargs@17.7.2:\n    dependencies:\n      require-directory: 2.1.1\n" > app/pnpm-lock.yaml' || fail "require-directory must pass: $(cat "$T/out")"
# A symlinked working_directory walks its target's parents.
run site 'mkdir -p apps/site && ln -s apps/site site && echo ws > apps/pnpm-lock.yaml && echo "packages: [site]" > apps/pnpm-workspace.yaml && echo root > pnpm-lock.yaml' || fail "symlink: $(cat "$T/out")"
[ "$(cat "$T/tmp/pages-build-app-fetch/pnpm-lock.yaml")" = ws ] || fail "a symlinked working_directory must use its target's workspace lockfile"
# A symlinked lockfile is refused: cp would follow it anywhere.
if run app 'mkdir -p app && echo lock > real.yaml && ln -s ../real.yaml app/pnpm-lock.yaml'; then fail "a symlinked lockfile must fail"; fi
grep -q 'must be a regular file' "$T/out" || fail "symlink error: $(cat "$T/out")"
# patchedDependencies is left out of the fetch's copy (its patch files are
# not there); everything else is kept as is.
run app 'mkdir -p app && printf "lockfileVersion: '"'"'9.0'"'"'\npatchedDependencies:\n  left-pad@1.3.0:\n    hash: abc\n    path: patches/left-pad@1.3.0.patch\nimporters:\n  .:\n    dependencies: {}\n" > app/pnpm-lock.yaml' || fail "patched lockfile must pass: $(cat "$T/out")"
[ "$(cat "$T/tmp/pages-build-app-fetch/pnpm-lock.yaml")" = "$(printf "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies: {}")" ] || fail "the fetch copy must drop only patchedDependencies: $(cat "$T/tmp/pages-build-app-fetch/pnpm-lock.yaml")"
if run app 'mkdir -p app'; then fail "no lockfile must fail"; fi
grep -q 'No pnpm-lock.yaml' "$T/out" || fail "no lockfile error"

# The full checkout after the sparse one gets every file. This replays
# actions/checkout v7.0.1's git commands (sparseCheckoutNonConeMode, then
# disableSparseCheckout) with "Prepare the full checkout" between them.
replay() {
  rm -rf "$T/src" "$T/ws2"; mkdir -p "$T/src/app" "$T/src/package.json"
  (cd "$T/src" && git init -q && echo '{}' > app/package.json && echo h > app/.pnpmfile.cjs && echo x > package.json/.yarnrc && git add -A && git -c user.name=t -c user.email=t@t commit -qm i)
  git init -q "$T/ws2"
  (cd "$T/ws2" && git remote add origin "$T/src" && git fetch -q origin 2>/dev/null &&
    git config core.sparseCheckout true && printf '\npackage.json\n!package.json/\n' >> "$(git rev-parse --git-path info/sparse-checkout)" && git checkout -q -f FETCH_HEAD &&
    [ ! -e app/.pnpmfile.cjs ] && [ ! -e package.json/.yarnrc ] &&
    { [ "$1" = noprep ] || bash "$T/fetch.sh.prep"; } &&
    git sparse-checkout disable && { git config --unset extensions.worktreeConfig || true; } && git checkout -q -f FETCH_HEAD &&
    bash "$T/fetch.sh.check" && [ -f app/.pnpmfile.cjs ] && [ -f package.json/.yarnrc ]) >"$T/out" 2>&1
}
replay prep || fail "the full checkout must hold every file: $(cat "$T/out")"
if replay noprep; then fail "without Prepare the full checkout, the check must fail"; fi
grep -q 'still a sparse checkout' "$T/out" || fail "sparse check error: $(cat "$T/out")"

# Symlinks on the working directory's walk are refused before setup.
sym() {
  rm -rf "$T/g"; mkdir -p "$T/g"
  (cd "$T/g" && git init -q && eval "$2" && git add -A && git -c user.name=t -c user.email=t@t commit -qm i && WORKING_DIRECTORY="$1" bash "$T/fetch.sh.symlinks") >"$T/out" 2>&1
}
sym app 'mkdir -p app && echo "{}" > app/package.json && echo lock > pnpm-lock.yaml' || fail "plain layout must pass: $(cat "$T/out")"
sym ./app/ 'mkdir -p app && echo "{}" > app/package.json' || fail "./app/ must pass: $(cat "$T/out")"
sym . 'echo "{}" > package.json' || fail ". must pass: $(cat "$T/out")"
if sym site 'mkdir -p apps/site && echo "{}" > apps/site/package.json && ln -s apps/site site'; then fail "a symlinked working_directory must fail"; fi
grep -q 'goes through the symlink site' "$T/out" || fail "symlinked wd error: $(cat "$T/out")"
if sym apps/x/app 'mkdir -p real/app apps/x && ln -s ../../real/app apps/x/app'; then fail "a symlinked deeper folder must fail"; fi
for f in pnpm-lock.yaml .npmrc .nvmrc package.json pnpm-workspace.yaml; do
  if sym app "mkdir -p app && echo x > real && ln -s ../real app/${f}"; then fail "a symlinked app/${f} must fail"; fi
  grep -q "${f} must be a regular file" "$T/out" || fail "symlink ${f} error: $(cat "$T/out")"
  if sym app "mkdir -p app && echo x > real2 && ln -s real2 ${f}"; then fail "a symlinked root ${f} must fail"; fi
done
sym app 'mkdir -p app other && echo x > other/real && ln -s real other/package.json' || fail "a symlink off the walk must pass: $(cat "$T/out")"

# The self-test fixture's .pnpmfile.cjs refuses the token, so self-test's
# pages-build-app run proves the fetch never loads it.
if NODE_AUTH_TOKEN=x node -e 'require(process.argv[1])' "$ROOT/tests/fixtures/pages-app/.pnpmfile.cjs" 2>/dev/null; then fail "the fixture pnpmfile must refuse NODE_AUTH_TOKEN"; fi
env -u NODE_AUTH_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL node -e 'require(process.argv[1])' "$ROOT/tests/fixtures/pages-app/.pnpmfile.cjs" || fail "the fixture pnpmfile should load without a token"
grep -q '^pnpmfileChecksum:' "$ROOT/tests/fixtures/pages-app/pnpm-lock.yaml" || fail "the fixture lockfile must record the pnpmfile"
echo "pages-build-app-fetch tests passed"
