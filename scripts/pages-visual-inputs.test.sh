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
    DIST_PATH="${DIST_PATH-dist}" BUILD_SCRIPT="${BUILD_SCRIPT-build}" DEPENDENCY_STORE="${DEPENDENCY_STORE-}" EVENT_NAME="$1" DRY_RUN="$2" VISUAL_SCRIPT="$3" REPORT_NAME="$4" PREVIEW_URL="${5:-}" REPORT_URL="${6:-}" \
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
# build_script (.github#277): one package.json script name, like visual_script.
BUILD_SCRIPT=build:app run pull_request false test:visual visual-report || fail "build_script build:app should pass: $(cat "$T/out")"
# shellcheck disable=SC2016 # literal shell characters
for bad in 'build;id' 'build $(id)' '-x' ':x' "a'b" ''; do
  if BUILD_SCRIPT="$bad" run pull_request false test:visual visual-report; then fail "build_script '${bad}' should fail"; fi
  grep -q 'build_script must be one package.json script name' "$T/out" || fail "no error for build_script '${bad}'"
done
for bad in 'a/b' '-a' '' 'a b' "$(printf 'a%.0s' $(seq 1 62))"; do
  if run pull_request false test:visual "$bad"; then fail "report_name '${bad}' should fail"; fi
done
# dependency_store (.github#277): an artifact name from pages-visual-deps.yml.
DEPENDENCY_STORE=visual-deps-run-1-1 run pull_request false test:visual visual-report || fail "dependency_store should pass: $(cat "$T/out")"
# shellcheck disable=SC2016 # literal shell characters
for bad in 'a/b' '../x' '-a' 'a b' 'a;id' '$(id)'; do
  if DEPENDENCY_STORE="$bad" run pull_request false test:visual visual-report; then fail "dependency_store '${bad}' should fail"; fi
  grep -q 'dependency_store must be an artifact name' "$T/out" || fail "no error for dependency_store '${bad}'"
done

# pages-visual-deps.yml's input checks (BEGIN/END pages-visual-deps-inputs).
python3 -I - "$ROOT/.github/workflows/pages-visual-deps.yml" "$T/deps.sh" <<'PY' || fail "could not extract pages-visual-deps-inputs"
import sys, yaml
wf = yaml.safe_load(open(sys.argv[1]))
step = [s for s in wf["jobs"]["fetch"]["steps"] if s.get("name") == "Validate inputs"][0]
assert wf["jobs"]["fetch"]["steps"][0] is step, "Validate inputs must run first"
open(sys.argv[2], "w").write(step["run"])
PY
deps() { GITHUB_OUTPUT="$T/deps-out" GITHUB_RUN_ID=1 GITHUB_RUN_ATTEMPT=1 WORKING_DIRECTORY="$1" REPORT_NAME="${2-visual}" BASE_INPUT="${3-}" bash "$T/deps.sh" >"$T/out" 2>&1; }
for good in . apps/web site tests/fixtures/pages-visual-app a.b/c_d-1; do
  deps "$good" || fail "deps working_directory '${good}' should pass: $(cat "$T/out")"
done
grep -qx 'artifact_name=visual-deps-run-1-1' "$T/deps-out" || fail "deps artifact name: $(cat "$T/deps-out")"
# shellcheck disable=SC2016 # literal shell characters
for bad in '' './site' 'site/' '/site' '../x' 'a/../b' 'a//b' 'a b' '$(id)' '..'; do
  if deps "$bad"; then fail "deps working_directory '${bad}' should fail"; fi
done
if deps . 'a/b'; then fail "deps report_name 'a/b' should fail"; fi
if deps . visual abc; then fail "deps base_sha 'abc' should fail"; fi
deps . visual "$(printf 'a%.0s' $(seq 1 40))" || fail "deps 40-hex base_sha should pass"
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

# Both builds run build_script. pages-visual.yml holds no secret and no
# token in the job that runs pull request code; with dependency_store both
# builds install offline from the pages-visual-deps.yml store (.github#277).
python3 -I - "$ROOT/.github/workflows/pages-visual.yml" <<'PY' || fail "pages-visual.yml build or token steps"
import re, sys, yaml
text = open(sys.argv[1]).read()
wf = yaml.safe_load(text)
on = wf.get("on", wf.get(True))
call = on["workflow_call"]
assert call["inputs"]["build_script"]["default"] == "build", "build_script must default to build"
assert "secrets" not in call, "pages-visual.yml takes no secrets"
assert call["inputs"]["dependency_store"]["default"] == "", "dependency_store must default to empty"
capture = wf["jobs"]["capture"]
assert capture["permissions"] == {"contents": "read"}, capture["permissions"]
code = yaml.safe_dump(capture)
for word in ("secrets.", "github.token", "GITHUB_TOKEN", "NODE_AUTH_TOKEN"):
    assert word not in code, f"capture mentions {word}"
assert capture["env"]["DEPENDENCY_STORE"] == "${{ inputs.dependency_store }}", capture["env"]
steps = {s.get("name"): s for s in capture["steps"]}
dl = steps["Download the dependency store"]
assert dl["if"] == "${{ inputs.dependency_store != '' }}", dl["if"]
assert dl["with"] == {"name": "${{ inputs.dependency_store }}", "path": "${{ runner.temp }}/visual-deps-download"}, dl["with"]
unpack = steps["Unpack the dependency store"]
assert unpack["if"] == dl["if"], unpack["if"]
assert 'tar -xf "${RUNNER_TEMP}/visual-deps-download/visual-deps-store.tar" -C "${store}" --no-same-owner' in unpack["run"], unpack["run"]
offline = 'pnpm install --frozen-lockfile --offline --store-dir "${RUNNER_TEMP}/visual-deps-store"'
names = [s.get("name") for s in capture["steps"]]
for name in ("Build the base", "Build the pull request"):
    assert names.index("Unpack the dependency store") < names.index(name), name
    run = steps[name]["run"]
    assert 'pnpm run "${BUILD_SCRIPT}"' in run, f"{name} must run build_script"
    assert not re.search(r"^\s*pnpm build\s*$", run, re.M), f"{name} still runs pnpm build"
    assert steps[name]["env"]["BUILD_SCRIPT"] == "${{ inputs.build_script }}", name
    m = re.search(r'if \[ -n "\$\{DEPENDENCY_STORE\}" \]; then\n\s*(.+)\n', run)
    assert m and m.group(1).strip() == offline, f"{name} must install offline from the store: {m and m.group(1)}"
assert not [n for n in names if n and n.startswith("Fetch")], names
PY

# pages-visual-deps.yml: the only token is the run's own, in one step that
# runs no project code, on every pull request (Dependabot and forks too).
python3 -I - "$ROOT/.github/workflows/pages-visual-deps.yml" "$T/fetch.sh" "$T/pm.sh" "$T/prep.sh" <<'PY' || fail "pages-visual-deps.yml token step"
import re, sys, yaml
text = open(sys.argv[1]).read()
wf = yaml.safe_load(text)
on = wf.get("on", wf.get(True))
assert "secrets" not in on["workflow_call"], "pages-visual-deps.yml takes no secrets"
assert "secrets." not in text, "pages-visual-deps.yml reads no secret"
assert wf["permissions"] == {}, wf["permissions"]
assert list(wf["jobs"]) == ["fetch"], list(wf["jobs"])
job = wf["jobs"]["fetch"]
assert job["permissions"] == {"contents": "read", "packages": "read"}, job["permissions"]
# Compiled code an earlier job left in /tmp is not loaded, in any step (.github#446, .github#453).
assert wf.get("env") == {"NODE_DISABLE_COMPILE_CACHE": "1", "DISABLE_V8_COMPILE_CACHE": "1"} and "env" not in job, (wf.get("env"), job.get("env"))
assert text.count("NODE_DISABLE_COMPILE_CACHE") == 1 and "NODE_COMPILE_CACHE" not in text, "only the workflow sets it"
assert text.count("DISABLE_V8_COMPILE_CACHE") == 1, "only the workflow sets Yarn 1's compile cache"
# Exactly this: skipped on a fork's pull request (#61), and no actor or
# Dependabot condition, so Dependabot pull requests are not skipped.
want = ("(github.event_name != 'pull_request' || "
        "contains(fromJSON('[\"opened\",\"reopened\",\"synchronize\"]'), github.event.action)) && "
        "(github.event.pull_request == null || github.event.pull_request.head.repo.full_name == github.repository)")
assert " ".join(job["if"].split()) == want, job["if"]
assert "actor" not in job["if"] and "dependabot" not in job["if"].lower(), job["if"]
token_steps = [s for s in job["steps"] if "token" in yaml.safe_dump(s.get("env", {})).lower()]
assert [s["name"] for s in token_steps] == ["Fetch the dependencies"], [s.get("name") for s in token_steps]
fetch = token_steps[0]
assert fetch["env"]["NODE_AUTH_TOKEN"] == "${{ (github.event.pull_request == null || github.event.pull_request.head.repo.full_name == github.repository) && github.token || '' }}", fetch["env"]
names = [s.get("name") for s in job["steps"]]
assert names.index("Set up Node.js") < names.index("Check the pnpm version") < names.index("Set up pnpm") < names.index("Fetch the dependencies"), names
open(sys.argv[3], "w").write([s for s in job["steps"] if s.get("name") == "Check the pnpm version"][0]["run"])
run = fetch["run"]
for bad in ("pnpm install", "pnpm run", "pnpm exec", "pnpm build", "npx", "node "):
    assert bad not in run, f"the fetch step must not run {bad}"
fetches = re.findall(r"pnpm fetch[^\n)]*", run)
assert fetches and all("--ignore-scripts" in f and "--ignore-pnpmfile" in f for f in fetches), fetches
assert re.findall(r"\bcp [^\n]*", run) == ['cp "${lockfile}" "${dir}/pnpm-lock.yaml"'], "only the lockfile is copied"
assert "'@singleton-sd:registry=https://npm.pkg.github.com/' '//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}' > \"${dir}/.npmrc\"" in run, "the fetch .npmrc sends the token to npm.pkg.github.com only"
for s in job["steps"]:
    if "actions/checkout@" in s.get("uses", ""):
        assert s["with"]["persist-credentials"] is False, s["name"]
        assert s["with"]["sparse-checkout-cone-mode"] is False and "sparse-checkout" in s["with"], s["name"]
        # Each file pattern has a !name/ line, so a folder of that name
        # (and its contents) stays out (.github#332).
        pats = [l.strip() for l in s["with"]["sparse-checkout"].splitlines() if l.strip()]
        files = [p for p in pats if not p.startswith("!")]
        for p in files:
            assert "!" + re.search(r"[^/}]+$", p).group(0) + "/" in pats, (s["name"], p, pats)
# pnpm/action-setup gets the checked version, so devEngines cannot pick
# another pnpm (.github#332).
check = [s for s in job["steps"] if s.get("name") == "Check the pnpm version"][0]
setup = [s for s in job["steps"] if s.get("name") == "Set up pnpm"][0]
assert check.get("id") == "pnpm", check.get("id")
assert setup["with"].get("version") == "${{ steps.pnpm.outputs.version }}", setup["with"]
# Set up pnpm (its pnpm self-update) reads no user or global config either
# (.github#312): the empty config is made in the step just before it.
prep = job["steps"][names.index("Set up pnpm") - 1]
assert prep.get("name") == "Prepare empty npm config", prep.get("name")
cfg = "${{ runner.temp }}/visual-deps-config"
assert setup.get("env") == {"NPM_CONFIG_USERCONFIG": f"{cfg}/user.npmrc", "NPM_CONFIG_GLOBALCONFIG": f"{cfg}/global.npmrc", "XDG_CONFIG_HOME": f"{cfg}/xdg", "npm_config_store_dir": "${{ runner.temp }}/visual-deps-setup-store", "XDG_CACHE_HOME": "${{ runner.temp }}/visual-deps-cache", "TMPDIR": "${{ runner.temp }}/visual-deps-tmp", "HOME": "${{ runner.temp }}/visual-deps-home"}, setup.get("env")
# Its own folder, whose parents the step before checks (.github#446).
assert setup["with"].get("dest") == "${{ runner.temp }}/visual-deps-setup-pnpm", setup["with"]
open(sys.argv[4], "w").write(prep["run"])
# One allowlist in both places.
def allow(text, where):
    m = re.findall(r"# BEGIN npm-config-allow\n\s*case \"\$\{v,,\}\" in\n\s*([^\n]*)\) ;;\n", text)
    assert len(m) == 1, (where, m)
    return m[0]
assert allow(prep["run"], "prep") == allow(run, "fetch"), "the two npm-config-allow lists differ"
assert "artifact_name" in on["workflow_call"]["outputs"]
up = [s for s in job["steps"] if "actions/upload-artifact@" in s.get("uses", "")]
assert len(up) == 1 and up[0]["with"]["path"] == "${{ env.DEPS_TAR }}", up
open(sys.argv[2], "w").write(run)
PY

# The fetch step's behaviour, with a stub pnpm that records what it sees.
mkdir -p "$T/bin" "$T/fe"
cat >"$T/bin/pnpm" <<'SH'
#!/usr/bin/env bash
{ echo "pwd=$(pwd)"; echo "args=$*"; echo "files=$(ls -A | tr '\n' ' ')"; echo "token=${NODE_AUTH_TOKEN:-}"; echo "workspace=${NPM_CONFIG_WORKSPACE_DIR:-}"; echo "userconfig=${NPM_CONFIG_USERCONFIG:-}"; env | grep -i -E '^(p?npm_config_[^=]*|xdg_config_home)=' | grep -v -E '^(NPM_CONFIG_USERCONFIG|NPM_CONFIG_GLOBALCONFIG|NPM_CONFIG_WORKSPACE_DIR|XDG_CONFIG_HOME)=' | grep -v -i -E '^p?npm_config_(https_proxy|http_proxy|proxy|noproxy|no_proxy|cafile|ca)=' | sed 's/^/stray=/'; echo "proxy=${npm_config_https_proxy:-}"; echo "globalconfig=${NPM_CONFIG_GLOBALCONFIG:-}"; echo "xdg=${XDG_CONFIG_HOME:-}"; echo "cache=${XDG_CACHE_HOME:-}"; env | grep -i '^xdg_cache_home=' | grep -v '^XDG_CACHE_HOME=' | sed 's/^/stray=/'; [ -d "${XDG_CACHE_HOME:-/nonexistent}" ] && [ -z "$(ls -A "${XDG_CACHE_HOME}")" ] && echo "emptycache=${XDG_CACHE_HOME}"; [ -d "${TMPDIR:-/nonexistent}" ] && [ -z "$(ls -A "${TMPDIR}")" ] && echo "emptytmp=${TMPDIR}"; [ -d "${HOME:-/nonexistent}" ] && [ -z "$(ls -A "${HOME}")" ] && echo "emptyhome=${HOME}"; echo "gitprotocols=${GIT_ALLOW_PROTOCOL:-}"; for f in "${NPM_CONFIG_USERCONFIG:-/nonexistent}" "${NPM_CONFIG_GLOBALCONFIG:-/nonexistent}"; do [ -f "$f" ] && [ ! -s "$f" ] && echo "empty=$f"; done; [ -d "${XDG_CONFIG_HOME:-/nonexistent}" ] && [ -z "$(ls -A "${XDG_CONFIG_HOME}")" ] && echo "emptydir=${XDG_CONFIG_HOME}"; } >>"$PNPM_LOG"
store=""; while [ $# -gt 0 ]; do [ "$1" = --store-dir ] && store="$2"; shift; done
mkdir -p "$store/v10/files/00" && printf '#!/bin/sh\n' >"$store/v10/files/00/bin-exec" && chmod +x "$store/v10/files/00/bin-exec"
[ -z "${PNPM_FAIL:-}" ]
SH
chmod +x "$T/bin/pnpm"
fetch_run() {
  # repo_private working_directory [base]
  rm -rf "$T/fe/ws" "$T/fe/tmp" "$T/fe/log" "$T/fe/env"; mkdir -p "$T/fe/ws" "$T/fe/tmp"
  # shellcheck disable=SC2016 # a literal ${NODE_AUTH_TOKEN} in the planted _auth
  (cd "$T/fe/ws" && eval "$4" && env PATH="$T/bin:$PATH" PNPM_LOG="$T/fe/log" NODE_AUTH_TOKEN=tok npm_config_userconfig="$T/planted.npmrc" Npm_Config_GlobalConfig="$T/planted.npmrc" pnpm_config_userconfig="$T/planted.npmrc" PNPM_CONFIG_GLOBALCONFIG="$T/planted.npmrc" npm_config_workspace_dir="$T/planted" pnpm_config_npmrc_auth_file="$T/planted.npmrc" PNPM_CONFIG_NPMRC_AUTH_FILE="$T/planted.npmrc" pnpm_config__auth='{"x":"${NODE_AUTH_TOKEN}"}' npm_config_registry=https://planted.invalid/ xdg_config_home="$T/planted" XDG_CACHE_HOME="$T/planted" xdg_cache_home="$T/planted" npm_config_https_proxy=http://proxy.invalid:3128 'npm_config_@singleton-sd:registry=https://planted.invalid/' 'pnpm_config_npmrc-auth-file=/planted' npm_config_strict_ssl=false GIT_ALLOW_PROTOCOL=ssh:ext NPM_CONFIG_STORE_DIR=/planted-store npm_config_store_dir=/planted-store RUNNER_TEMP="$T/fe/tmp" GITHUB_ENV="$T/fe/env" \
    REPO_PRIVATE="$1" WORKING_DIRECTORY="$2" BASE_SHA="$3" bash "$T/fetch.sh") >"$T/out" 2>&1
}
lock_pub='lockfileVersion: 9.0'
lock_priv="  '@singleton-sd/kit-ui@1.0.0':"
fetch_run true apps/web "" "mkdir -p apps/web && echo '${lock_priv}' > apps/web/pnpm-lock.yaml" || fail "private repo fetch should pass: $(cat "$T/out")"
grep -qx "files=.npmrc package.json pnpm-lock.yaml " "$T/fe/log" || fail "the fetch folder must hold only the lockfile, the .npmrc and an empty package.json: $(cat "$T/fe/log")"
[ "$(cat "$T/fe/tmp/visual-deps-pr/package.json")" = "{}" ] || fail "the fetch package.json must be {} (.github#343)"
grep -qx "workspace=$T/fe/tmp/visual-deps-pr" "$T/fe/log" || fail "the fetch must pin NPM_CONFIG_WORKSPACE_DIR to its own folder (.github#343): $(cat "$T/fe/log")"
# No user or global config from a reused runner (.github#312): empty files and
# an empty XDG folder in RUNNER_TEMP.
cfg="$T/fe/tmp/visual-deps-config"
for want in "userconfig=$cfg/user.npmrc" "globalconfig=$cfg/global.npmrc" "xdg=$cfg/xdg" "empty=$cfg/user.npmrc" "empty=$cfg/global.npmrc" "emptydir=$cfg/xdg"; do
  grep -qx "$want" "$T/fe/log" || fail "the fetch must run with empty user and global config ($want, .github#312): $(cat "$T/fe/log")"
done
# Nor cached package metadata (.github#445) or files in /tmp (.github#446):
# an empty cache folder and TMPDIR. Nor modules in the runner user's HOME.
for want in "cache=$T/fe/tmp/visual-deps-cache" "emptycache=$T/fe/tmp/visual-deps-cache" "emptytmp=$T/fe/tmp/visual-deps-tmp" "emptyhome=$T/fe/tmp/visual-deps-home"; do
  grep -qx "$want" "$T/fe/log" || fail "the fetch must run with an empty cache folder, TMPDIR and HOME ($want, .github#445, .github#446): $(cat "$T/fe/log")"
done
# Nor the runner user's ~/.ssh/config, which ssh reads whatever HOME says.
grep -qx "gitprotocols=https" "$T/fe/log" || fail "git must use https only in the fetch (.github#446): $(cat "$T/fe/log")"
# No other npm_config_* or pnpm_config_* setting reaches pnpm, in any case:
# pnpm 11 takes a lowercase npm_config_userconfig over the uppercase one, and
# pnpm_config_npmrc_auth_file over both. Proxy settings still do.
if grep -q '^stray=' "$T/fe/log"; then fail "a planted npm or pnpm setting reached pnpm: $(grep '^stray=' "$T/fe/log")"; fi
grep -qx "proxy=http://proxy.invalid:3128" "$T/fe/log" || fail "the runner's npm proxy setting must reach pnpm: $(cat "$T/fe/log")"
grep -qx "args=fetch --store-dir $T/fe/tmp/visual-deps-store --ignore-scripts --ignore-pnpmfile" "$T/fe/log" || fail "fetch args: $(cat "$T/fe/log")"
grep -qx "token=tok" "$T/fe/log" || fail "the fetch should see the token"
# shellcheck disable=SC2016 # literal ${NODE_AUTH_TOKEN}
[ "$(cat "$T/fe/tmp/visual-deps-pr/.npmrc")" = "$(printf '%s\n' '@singleton-sd:registry=https://npm.pkg.github.com/' '//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}')" ] || fail "fetch .npmrc"
tar -tvf "$T/fe/tmp/visual-deps-store.tar" | grep -q '^-rwx.*bin-exec$' || fail "the store tar must keep executable bits"
grep -qx "DEPS_TAR=$T/fe/tmp/visual-deps-store.tar" "$T/fe/env" || fail "DEPS_TAR"
if fetch_run false apps/web "" "mkdir -p apps/web && echo '${lock_priv}' > apps/web/pnpm-lock.yaml"; then fail "a public repo with @singleton-sd packages must be refused"; fi
grep -q 'This repository is public' "$T/out" || fail "no public-repo error: $(cat "$T/out")"
[ ! -e "$T/fe/log" ] || fail "pnpm must not run in a public repo with @singleton-sd packages"
fetch_run false . "" "echo '${lock_pub}' > pnpm-lock.yaml" || fail "a public repo with public packages should pass: $(cat "$T/out")"
[ ! -s "$T/fe/tmp/visual-deps-pr/.npmrc" ] || fail "a public repo's fetch .npmrc must hold no token line: $(cat "$T/fe/tmp/visual-deps-pr/.npmrc")"
# A pnpm rc left in the config folder by an earlier step is not read.
fetch_run true . "" "echo '${lock_pub}' > pnpm-lock.yaml && mkdir -p '$T/fe/tmp/visual-deps-config/xdg/pnpm' && echo 'registry=https://planted.invalid/' > '$T/fe/tmp/visual-deps-config/xdg/pnpm/rc' && echo x > '$T/fe/tmp/visual-deps-config/user.npmrc'" || fail "fetch with a leftover config should pass: $(cat "$T/out")"
grep -qx "emptydir=$T/fe/tmp/visual-deps-config/xdg" "$T/fe/log" || fail "a leftover pnpm rc must be removed before the fetch: $(cat "$T/fe/log")"
grep -qx "empty=$T/fe/tmp/visual-deps-config/user.npmrc" "$T/fe/log" || fail "a leftover user.npmrc must be emptied: $(cat "$T/fe/log")"
# Nor is what Set up pnpm left in the cache folder, TMPDIR or HOME (.github#445).
fetch_run true . "" "echo '${lock_pub}' > pnpm-lock.yaml && mkdir -p '$T/fe/tmp/visual-deps-cache/pnpm' '$T/fe/tmp/visual-deps-tmp/left' '$T/fe/tmp/visual-deps-home/.node_modules'" || fail "fetch with a leftover cache should pass: $(cat "$T/out")"
grep -qx "emptycache=$T/fe/tmp/visual-deps-cache" "$T/fe/log" || fail "a leftover cache must be removed before the fetch: $(cat "$T/fe/log")"
grep -qx "emptytmp=$T/fe/tmp/visual-deps-tmp" "$T/fe/log" || fail "a leftover TMPDIR must be emptied before the fetch: $(cat "$T/fe/log")"
grep -qx "emptyhome=$T/fe/tmp/visual-deps-home" "$T/fe/log" || fail "a leftover HOME must be emptied before the fetch: $(cat "$T/fe/log")"

# "Prepare empty npm config": makes the empty config, and fails on any npm or
# pnpm setting in the environment other than proxy and CA ones, in any case.
prep_run() {
  # shellcheck disable=SC2016 # expanded by the inner bash
  env -i PATH="$PATH" RUNNER_TEMP="$T" "$@" bash -c 'mkdir -p "$RUNNER_TEMP/visual-deps-config/xdg/pnpm" && echo x > "$RUNNER_TEMP/visual-deps-config/xdg/pnpm/rc" && bash "$0"' "$T/prep.sh" >"$T/out" 2>&1
}
# The exact names Set up pnpm's env: replaces pass too.
prep_run npm_config_https_proxy=http://p.invalid NPM_CONFIG_NOPROXY=localhost Pnpm_Config_CaFile=/x.pem NPM_CONFIG_USERCONFIG=/x NPM_CONFIG_GLOBALCONFIG=/x XDG_CONFIG_HOME=/x || fail "proxy and CA settings should pass: $(cat "$T/out")"
for f in user.npmrc global.npmrc; do
  if [ ! -f "$T/visual-deps-config/$f" ] || [ -s "$T/visual-deps-config/$f" ]; then fail "prepare must make an empty $f"; fi
done
if [ ! -d "$T/visual-deps-config/xdg" ] || [ -n "$(ls -A "$T/visual-deps-config/xdg")" ]; then fail "prepare must leave an empty xdg folder"; fi
# The pnpm store folder passes in the one spelling Set up pnpm's env:
# replaces (.github#362): singleton-ci-docker sets it. Proxy and CA
# settings still pass with it; other spellings and names still fail.
mkdir -p "$T/visual-deps-setup-store/left"
prep_run npm_config_store_dir=/s || fail "npm_config_store_dir should pass: $(cat "$T/out")"
if [ -e "$T/visual-deps-setup-store" ]; then fail "prepare must remove a leftover setup store"; fi
prep_run npm_config_store_dir=/s npm_config_https_proxy=http://p.invalid NPM_CONFIG_CAFILE=/x.pem || fail "store dir with proxy and CA should pass: $(cat "$T/out")"
for bad in NPM_CONFIG_STORE_DIR=/s Npm_Config_Store_Dir=/s npm_config_store_dir_x=/s npm_config_store=/s pnpm_config_store_dir=/s npm_config_registry=https://x.invalid/ NPM_CONFIG_REGISTRY=https://x.invalid/ Npm_Config_Registry=https://x.invalid/ npm_config__authToken=t NPM_CONFIG__AUTHTOKEN=t npm_config__authtoken=t; do
  if prep_run npm_config_store_dir=/s "$bad"; then fail "prepare must refuse ${bad%%=*} beside npm_config_store_dir"; fi
  grep -q "^::error::The runner environment sets ${bad%%=*}\." "$T/out" || fail "no stray error naming ${bad%%=*}: $(cat "$T/out")"
done
for bad in npm_config_userconfig=/x npm_config_globalconfig=/x PNPM_CONFIG_USERCONFIG=/x pnpm_config_npmrc_auth_file=/x PNPM_CONFIG_NPMRC_AUTH_FILE=/x 'pnpm_config__auth={}' npm_config_registry=https://x.invalid/ Npm_Config_Workspace_Dir=/x 'npm_config_@singleton-sd:registry=https://x.invalid/' 'pnpm_config_npmrc-auth-file=/x' npm_config_strict_ssl=false; do
  if prep_run "$bad"; then fail "prepare must refuse ${bad%%=*}"; fi
  grep -q "^::error::The runner environment sets ${bad%%=*}\." "$T/out" || fail "no stray error naming ${bad%%=*}: $(cat "$T/out")"
done
rm -rf "$T/visual-deps-config"

# Set up pnpm starts with an empty cache folder and HOME, a clean TMPDIR, and no folder of its own
# (.github#445, .github#446).
mkdir -p "$T/visual-deps-cache/pnpm" "$T/visual-deps-setup-pnpm/node_modules" "$T/visual-deps-tmp/left" "$T/visual-deps-home/.node_modules"
prep_run XDG_CACHE_HOME=/x || fail "prepare with leftover folders should pass: $(cat "$T/out")"
if [ ! -d "$T/visual-deps-cache" ] || [ -n "$(ls -A "$T/visual-deps-cache")" ]; then fail "prepare must leave an empty cache folder"; fi
# TMPDIR holds only the two files that stop pnpm's search upward.
[ "$(find "$T/visual-deps-tmp" -mindepth 1 -printf '%P\n' | sort | paste -sd' ')" = "package.json pnpm-workspace.yaml" ] || fail "prepare must leave only the two stop files in TMPDIR: $(ls -A "$T/visual-deps-tmp")"
if [ "$(cat "$T/visual-deps-tmp/package.json")" != '{}' ] || [ "$(cat "$T/visual-deps-tmp/pnpm-workspace.yaml")" != 'packages: []' ]; then fail "the stop files in TMPDIR must be empty ones"; fi
if [ ! -d "$T/visual-deps-home" ] || [ -n "$(ls -A "$T/visual-deps-home")" ]; then fail "prepare must leave an empty HOME"; fi
if [ -e "$T/visual-deps-setup-pnpm" ]; then fail "prepare must remove a leftover setup folder"; fi
# A file pnpm or npm takes as a project or workspace, or a node_modules, in any
# parent of that folder is refused (.github#446): beside it, higher up, a link with no target, and a
# parent of RUNNER_TEMP's real path when RUNNER_TEMP is a link.
P="$(cd "$T" && pwd -P)/par"
mkdir -p "$P/home/work/_temp" "$P/other"
ln -s "$P/home/work/_temp" "$P/other/link"
for rt in "$P/home/work/_temp" "$P/other/link"; do
  prep_run RUNNER_TEMP="$rt" || fail "prepare with clean parents should pass: $(cat "$T/out")"
  for at in home/work/_temp home/work home .; do
    for f in package.json package.json5 package.yaml pnpm-workspace.yaml node_modules; do
      for kind in file dir link; do
        planted="$(cd "$P/$at" && pwd -P)/$f"
        if [ "$kind" = file ]; then echo '{}' >"$planted"; elif [ "$kind" = dir ]; then mkdir "$planted"; else ln -s "$P/missing" "$planted"; fi
        if prep_run RUNNER_TEMP="$rt"; then fail "prepare must refuse a $kind $planted (RUNNER_TEMP=$rt)"; fi
        grep -qF "::error::The runner has $planted, above" "$T/out" || fail "no error naming $planted: $(cat "$T/out")"
        rm -r "$planted"
      done
    done
  done
done
# The loop reaches / itself.
# shellcheck disable=SC2016 # literal ${parent}
grep -qF '[ "${parent}" = / ] && break' "$T/prep.sh" || fail "prepare must check every parent up to /"
rm -rf "$P" "$T/visual-deps-cache" "$T/visual-deps-tmp" "$T/visual-deps-home"

# Workspace: the nearest parent's lockfile.
fetch_run true apps/web "" "mkdir -p apps/web && echo '${lock_pub}' > pnpm-lock.yaml" || fail "workspace root lockfile should pass: $(cat "$T/out")"
grep -qx "pwd=$T/fe/tmp/visual-deps-pr" "$T/fe/log" || fail "workspace fetch dir"
if fetch_run true apps/web "" "mkdir -p apps/web"; then fail "no lockfile must fail"; fi
# A symlinked lockfile is refused, and pnpm never runs (.github#332).
if fetch_run true . "" "echo '${lock_pub}' > real.yaml && ln -s real.yaml pnpm-lock.yaml"; then fail "a symlinked lockfile must be refused"; fi
grep -q 'pnpm-lock.yaml is a symlink' "$T/out" || fail "no lockfile symlink error: $(cat "$T/out")"
[ ! -e "$T/fe/log" ] || fail "pnpm must not run on a symlinked lockfile"
# A stale lockfile inside a workspace: the workspace root's wins, as pnpm.
fetch_run true apps/web "" "mkdir -p apps/web && echo '${lock_pub}' > pnpm-lock.yaml && echo 'packages: [apps/*]' > pnpm-workspace.yaml && echo stale > apps/web/pnpm-lock.yaml" || fail "workspace with stale lockfile: $(cat "$T/out")"
[ "$(cat "$T/fe/tmp/visual-deps-pr/pnpm-lock.yaml")" = "${lock_pub}" ] || fail "the workspace root lockfile must win over a stale nested one"
# No workspace: the nearest lockfile.
fetch_run true apps/web "" "mkdir -p apps/web && echo root > pnpm-lock.yaml && echo '${lock_pub}' > apps/web/pnpm-lock.yaml" || fail "nearest lockfile: $(cat "$T/out")"
[ "$(cat "$T/fe/tmp/visual-deps-pr/pnpm-lock.yaml")" = "${lock_pub}" ] || fail "without a workspace the nearest lockfile wins"

# The pnpm version the pull request names must be a plain release.
pm() { printf '%s' "$1" > "$T/pkg.json"; : > "$T/pm.out"; PACKAGE_JSON="$T/pkg.json" GITHUB_OUTPUT="$T/pm.out" bash "$T/pm.sh" >"$T/out" 2>&1; }
for good in '{"packageManager":"pnpm@10.33.4"}' '{"packageManager":"pnpm@10.0.0+sha512.abc123"}' '{"packageManager":"pnpm@11.2.0"}' '{"packageManager":"pnpm@11.0.0"}' '{"packageManager":"pnpm@12.3.4"}' '{"packageManager":"pnpm@12.4.0"}' '{"packageManager":"pnpm@12.31.0+sha512.abc123"}' '{"packageManager":"pnpm@13.0.0"}'; do
  pm "$good" || fail "packageManager ${good} should pass: $(cat "$T/out")"
done
# pnpm fetch has no --ignore-scripts from 12.0.0 to 12.3.3 (.github#455).
for bad in 12.0.0 12.2.1 12.3.0 12.3.3 12.3.3+sha512.abc123; do
  if pm "{\"packageManager\":\"pnpm@$bad\"}"; then fail "pnpm $bad must be refused"; fi
  grep -q "^::error::pnpm ${bad%%+*} .*devEngines.*10\.33\.4.*12\.3\.4 or later.*#318" "$T/out" || fail "the error must name a version that works: $(cat "$T/out")"
  [ ! -s "$T/pm.out" ] || fail "a refused version must not be output"
done
# The version output is the plain X.Y.Z, without the hash (.github#332).
if ! pm '{"packageManager":"pnpm@10.0.0+sha512.abc123"}' || [ "$(cat "$T/pm.out")" != "version=10.0.0" ]; then fail "version output: $(cat "$T/pm.out")"; fi
pm '{"packageManager":"pnpm@11.2.0","devEngines":{"packageManager":{"name":"pnpm","version":"11.2.0"}}}' || fail "a matching devEngines should pass: $(cat "$T/out")"
[ "$(cat "$T/pm.out")" = "version=11.2.0" ] || fail "version output with devEngines: $(cat "$T/pm.out")"
pm '{"packageManager":"pnpm@10.0.0","devEngines":{"runtime":{"name":"node"}}}' || fail "devEngines without packageManager should pass: $(cat "$T/out")"
# A symlinked package.json is refused before it is read (.github#332).
printf '{"packageManager":"pnpm@10.0.0"}' > "$T/real.json"; ln -sf "$T/real.json" "$T/link.json"
if PACKAGE_JSON="$T/link.json" GITHUB_OUTPUT="$T/pm.out" bash "$T/pm.sh" >"$T/out" 2>&1; then fail "a symlinked package.json must be refused"; fi
grep -q 'package.json is a symlink' "$T/out" || fail "no symlink error: $(cat "$T/out")"
# A devEngines.packageManager that differs in any way is refused: version,
# a range, a number, another name, an array or null.
for bad in '{"packageManager":"pnpm@10.0.0","devEngines":{"packageManager":{"name":"pnpm","version":"7.0.0"}}}' \
  '{"packageManager":"pnpm@10.0.0","devEngines":{"packageManager":{"name":"pnpm","version":"^10.0.0"}}}' \
  '{"packageManager":"pnpm@10.0.0","devEngines":{"packageManager":{"name":"pnpm","version":7}}}' \
  '{"packageManager":"pnpm@10.0.0","devEngines":{"packageManager":{"name":"yarn","version":"10.0.0"}}}' \
  '{"packageManager":"pnpm@10.0.0","devEngines":{"packageManager":[{"name":"pnpm","version":"7.0.0"}]}}' \
  '{"packageManager":"pnpm@10.0.0","devEngines":{"packageManager":null}}'; do
  if pm "$bad"; then fail "devEngines ${bad} should fail"; fi
  grep -q 'devEngines.packageManager must be' "$T/out" || fail "no devEngines error for ${bad}: $(cat "$T/out")"
  [ ! -s "$T/pm.out" ] || fail "a refused devEngines must output no version"
done
# The error says the hash suffix is not checked (.github#343).
if pm '{"packageManager":"pnpm@latest"}'; then fail "pnpm@latest should fail"; fi
grep -q 'pnpm/action-setup does not check it' "$T/out" || fail "the packageManager error must say the hash is not checked: $(cat "$T/out")"
for bad in '{}' '{"packageManager":"pnpm@https://x.example/p.tgz"}' '{"packageManager":"pnpm@github:a/b"}' '{"packageManager":"npm@10.0.0"}' '{"packageManager":"pnpm@10.0.0","packageManag\u0065r":"pnpm@file:../x"}' '{"packageManager":"pnpm@latest"}' '{"packageManager":"pnpm@9.15.0"}' '{"packageManager":"pnpm@8.6.0+sha512.abc123"}'; do
  if pm "$bad"; then fail "packageManager ${bad} should fail"; fi
done
# The base is fetched too; a base that fails only warns.
fetch_run true . abc "echo '${lock_pub}' > pnpm-lock.yaml && mkdir -p .visual-deps-base && echo '${lock_pub}' > .visual-deps-base/pnpm-lock.yaml" || fail "base fetch should pass: $(cat "$T/out")"
[ "$(grep -c '^args=fetch' "$T/fe/log")" = 2 ] || fail "base and pull request should both be fetched"

# The app fixture refuses a token in its build and screenshot scripts.
cp -R "$ROOT/tests/fixtures" "$T/fx"
# Stand-in for the fixture's one dependency (installed offline in CI).
mkdir -p "$T/fx/pages-visual-app/node_modules/is-number"
printf '%s\n' '{"name":"is-number","version":"7.0.0","main":"index.js"}' > "$T/fx/pages-visual-app/node_modules/is-number/package.json"
printf '%s\n' 'module.exports = (n) => typeof n === "number";' > "$T/fx/pages-visual-app/node_modules/is-number/index.js"
(cd "$T/fx/pages-visual-app" && env -u GITHUB_TOKEN -u GH_TOKEN -u NODE_AUTH_TOKEN node ./build-app.mjs) || fail "app fixture build without a token should pass"
if (cd "$T/fx/pages-visual-app" && NODE_AUTH_TOKEN=x node ./build-app.mjs 2>/dev/null); then fail "app fixture build should refuse NODE_AUTH_TOKEN"; fi
if (cd "$T/fx/pages-visual-app" && GITHUB_TOKEN=x node ./build-app.mjs 2>/dev/null); then fail "app fixture build should refuse GITHUB_TOKEN"; fi
if (cd "$T/fx/pages-visual-app" && ACTIONS_ID_TOKEN_REQUEST_TOKEN=x VISUAL_SKIP_BASE=1 VISUAL_HEAD_SHA=abc node ./visual-app.mjs >/dev/null 2>&1); then fail "app fixture visual script should refuse an OIDC token"; fi
(cd "$T/fx/pages-visual-app" && env -u GITHUB_TOKEN -u GH_TOKEN -u NODE_AUTH_TOKEN VISUAL_SKIP_BASE=1 VISUAL_HEAD_SHA=abc node ./visual-app.mjs >/dev/null) || fail "app fixture visual script should pass"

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
