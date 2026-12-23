#!/usr/bin/env node
// .github#133: a step that runs Node before actions/setup-node in its job
// fails on the singleton-home-1 runners (Node is in the tool cache only).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadYaml } from "./check-caller-contract.mjs";
import {
  isNodeSetup,
  isShared,
  main,
  nodeBeforeSetup,
  nodeCommand,
  runNodeCommand,
  scriptCalls,
  scriptNodeCommand,
  stripComment,
  stripScript,
} from "./check-node-setup.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SETUP = "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce";


function wf(steps) {
  return { on: { workflow_call: {} }, jobs: { j: { "runs-on": "x", steps } } };
}

test("nodeCommand finds node, npm, npx, pnpm and corepack as commands only", () => {
  assert.equal(nodeCommand("node scripts/a.mjs gate"), "node");
  assert.equal(nodeCommand('PATCH_FILE="$p" node x.mjs > out'), "node");
  assert.equal(nodeCommand("set -e\n  export A\n  node x.mjs loop"), "node");
  assert.equal(nodeCommand("bash a.sh | node b.mjs"), "node");
  assert.equal(nodeCommand("npm pack --ignore-scripts"), "npm");
  assert.equal(nodeCommand("x=$(npx foo)"), "npx");
  assert.equal(nodeCommand("(npx foo)"), "npx");
  assert.equal(nodeCommand("rm -rf node_modules"), null);
  assert.equal(nodeCommand("echo hi # node later"), null);
  assert.equal(nodeCommand("git status -- ':(exclude,glob)**/node_modules/**'"), null);
  assert.equal(nodeCommand("pnpm install"), "pnpm");
  assert.equal(nodeCommand("pnpm-lock-check x"), null);
  // A # inside quotes is not a comment (.github#135 review).
  assert.equal(nodeCommand('echo "a #1" && node x.mjs'), "node");
  assert.equal(nodeCommand("echo 'a #1' && node x.mjs"), "node");
  assert.equal(nodeCommand("echo a#b; node x.mjs"), "node");
  // Prose in quotes is not a command; a command substitution in quotes is.
  assert.equal(nodeCommand('echo "::error::pnpm comes from package.json"'), null);
  assert.equal(nodeCommand("echo 'run node later'"), null);
  assert.equal(nodeCommand(`echo "Don't" ; node x.mjs; echo 'ok'`), "node");
  assert.equal(nodeCommand('bash -c "npm ci"'), "npm");
  assert.equal(nodeCommand("echo can't reach; node x"), "node");
  assert.equal(nodeCommand("echo it's ok && npm ci"), "npm");
  assert.equal(nodeCommand('echo "a; pnpm b" | tee x'), null);
  assert.equal(nodeCommand('v="$(node -v)"'), "node");
  assert.equal(nodeCommand('echo "x: $(pnpm --version)"'), "pnpm");
});

test("setup-node and setup-pnpm-node count as setup; lock-pin steps do not", () => {
  assert.ok(isNodeSetup({ uses: SETUP }));
  assert.ok(isNodeSetup({ uses: "./.github-workflows-src/actions/setup-pnpm-node", if: "${{ a }}" }));
  assert.ok(isNodeSetup({ uses: "singleton-sd/.github/actions/setup-pnpm-node@v1" }));
  assert.ok(isNodeSetup({ uses: "./actions/setup-pnpm-node" }));
  assert.ok(!isNodeSetup({ uses: "./actions/setup-pnpm-node-extra" }));
  assert.ok(!isNodeSetup({ uses: SETUP, if: "${{ github.run_attempt == 0 }}" }));
  assert.ok(!isNodeSetup({ uses: "actions/checkout@abc" }));
  assert.ok(!isNodeSetup({ run: "node x" }));
});

test("node before setup in a job is reported; after setup it is not", () => {
  const bad = wf([
    { name: "lock", if: "${{ github.run_attempt == 0 }}", uses: SETUP },
    { name: "Gate", run: "node gate.mjs" },
    { name: "setup", uses: SETUP },
    { name: "later", run: "node later.mjs" },
  ]);
  assert.deepEqual(nodeBeforeSetup(bad), [{ job: "j", step: "Gate", command: "node" }]);
  assert.deepEqual(nodeBeforeSetup(wf([{ uses: SETUP }, { run: "node a" }])), []);
});

test("stripComment keeps quoted and mid-word #", () => {
  assert.equal(stripComment('echo "x # y" # z'), 'echo "x # y" ');
  assert.equal(stripComment("echo 'x # y' # z"), "echo 'x # y' ");
  assert.equal(stripComment('echo "a \\" # b" # c'), 'echo "a \\" # b" ');
  assert.equal(stripComment("echo ${#x} a#b"), "echo ${#x} a#b");
  assert.equal(stripComment("# all"), "");
  // An unmatched quote falls back to the plain strip.
  assert.equal(stripComment("echo can't reach # retry with node"), "echo can't reach ");
  assert.equal(nodeCommand("echo can't reach host # retry with node later"), null);
});

test("a conditional setup covers only later steps with the same if", () => {
  const cond = "${{ steps.loop.outputs.run == 'true' }}";
  const w = wf([
    { name: "setup", if: cond, uses: SETUP },
    { name: "same", if: cond, run: "node a" },
    { name: "same bare", if: "steps.loop.outputs.run == 'true'", run: "node b" },
    { name: "none", run: "node c" },
    { name: "other", if: "${{ inputs.x }}", run: "node d" },
  ]);
  assert.deepEqual(
    nodeBeforeSetup(w).map((v) => v.step),
    ["none", "other"],
  );
  // continue-on-error setups may not have run.
  assert.equal(nodeBeforeSetup(wf([{ uses: SETUP, "continue-on-error": true }, { run: "node a" }])).length, 1);
  // success() is the default condition, so it counts as unconditional.
  assert.deepEqual(nodeBeforeSetup(wf([{ if: "${{ success() }}", uses: SETUP }, { run: "node a" }])), []);
});

test("setup in one job does not cover another job", () => {
  const w = {
    jobs: {
      a: { steps: [{ uses: SETUP }, { run: "node a" }] },
      b: { steps: [{ name: "Dispatch check", run: "node b" }] },
      c: { uses: "./.github/workflows/x.yml" },
    },
  };
  assert.deepEqual(nodeBeforeSetup(w), [{ job: "b", step: "Dispatch check", command: "node" }]);
});

test("a local composite that runs node counts as running node", () => {
  const root = mkdtempSync(join(tmpdir(), "node-setup-"));
  mkdirSync(join(root, "actions", "reader"), { recursive: true });
  writeFileSync(
    join(root, "actions", "reader", "action.yml"),
    "runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: bash a.sh | node b.mjs\n",
  );
  mkdirSync(join(root, "actions", "selfsetup"), { recursive: true });
  writeFileSync(
    join(root, "actions", "selfsetup", "action.yml"),
    `runs:\n  using: composite\n  steps:\n    - uses: ${SETUP}\n    - shell: bash\n      run: node b.mjs\n`,
  );
  const w = wf([
    { name: "Read", uses: "./.github-workflows-src/actions/reader" },
    { name: "Self", uses: "./actions/selfsetup" },
  ]);
  assert.deepEqual(nodeBeforeSetup(w, root), [{ job: "j", step: "Read", command: "node (in actions/reader)" }]);
  assert.deepEqual(nodeBeforeSetup(wf([{ uses: SETUP }, { uses: "./actions/reader" }]), root), []);
  // In a composite, setups split by if: (like setup-pnpm-node) count.
  mkdirSync(join(root, "actions", "split"), { recursive: true });
  writeFileSync(
    join(root, "actions", "split", "action.yml"),
    `runs:\n  using: composite\n  steps:\n    - if: inputs.a == 'x'\n      uses: ${SETUP}\n    - if: inputs.a != 'x'\n      uses: ${SETUP}\n    - shell: bash\n      run: pnpm install\n`,
  );
  assert.deepEqual(nodeBeforeSetup(wf([{ uses: "./actions/split" }]), root), []);
  // The repo's real setup-pnpm-node is a setup, not a Node-running step.
  assert.deepEqual(nodeBeforeSetup(wf([{ uses: "./actions/setup-pnpm-node" }, { run: "pnpm i" }]), ROOT), []);
  // A local composite that sets Node up counts as a setup, also nested.
  mkdirSync(join(root, "actions", "wrap"), { recursive: true });
  writeFileSync(
    join(root, "actions", "wrap", "action.yml"),
    "runs:\n  using: composite\n  steps:\n    - uses: ./actions/selfsetup\n    - shell: bash\n      run: node a\n",
  );
  assert.deepEqual(nodeBeforeSetup(wf([{ uses: "./actions/wrap" }, { run: "node b" }]), root), []);
  // A composite that runs node before its own setup is reported, not a setup.
  mkdirSync(join(root, "actions", "late"), { recursive: true });
  writeFileSync(
    join(root, "actions", "late", "action.yml"),
    `runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: node a\n    - uses: ${SETUP}\n`,
  );
  assert.deepEqual(nodeBeforeSetup(wf([{ name: "Late", uses: "./actions/late" }]), root), [
    { job: "j", step: "Late", command: "node (in actions/late)" },
  ]);
  // Nested local composites are followed; a cycle does not loop.
  mkdirSync(join(root, "actions", "outer"), { recursive: true });
  writeFileSync(
    join(root, "actions", "outer", "action.yml"),
    "runs:\n  using: composite\n  steps:\n    - uses: ./.github-workflows-src/actions/reader\n    - uses: ./actions/outer\n",
  );
  assert.deepEqual(nodeBeforeSetup(wf([{ name: "Outer", uses: "./actions/outer" }]), root), [
    { job: "j", step: "Outer", command: "node (in actions/reader) (in actions/outer)" },
  ]);
  assert.deepEqual(nodeBeforeSetup(wf([{ uses: "./actions/selfsetup" }, { uses: "./actions/selfsetup" }]), root), []);
});

// .github#137: scripts a step runs, and remote refs to this repo's actions.
function scriptRoot(scripts) {
  const root = mkdtempSync(join(tmpdir(), "node-setup-sh-"));
  mkdirSync(join(root, "scripts"), { recursive: true });
  for (const [name, body] of Object.entries(scripts)) writeFileSync(join(root, "scripts", name), body);
  return root;
}

test("stripScript drops comments, heredoc bodies and, with blankQuotes, quoted text", () => {
  assert.equal(stripScript("a # node\nb"), "a \nb");
  assert.equal(stripScript("echo 'x # y'"), "echo 'x # y'");
  assert.equal(stripScript("cat <<'PY'\nnpm x\nPY\nnode y"), "cat <<'PY'\nnode y");
  assert.equal(stripScript("cat <<-EOF\n\tnpm x\n\tEOF\nz"), "cat <<-EOF\nz");
  assert.equal(stripScript("x <<< node"), "x <<< node");
  const blank = (t) => stripScript(t, { blankQuotes: true });
  assert.equal(blank('fail "npm rejects it"'), 'fail ""');
  assert.equal(blank("python3 -c '\nprint(\"npm x\")\n# npm\n'"), "python3 -c ''");
  assert.equal(blank('v="$(npm view "${n}" version)"'), 'v="$(npm view "" version)"');
  assert.equal(blank('meta="$(python3 -c \'\nx = "pnpm"\n\' "$p")"'), 'meta="$(python3 -c \'\' "")"');
  assert.equal(blank("a=`node -v`"), "a=`node -v`");
  // Heredoc tags with - or a leading backslash, ANSI-C quotes, a case
  // pattern's ) in $( ) and a lone apostrophe do not hide later commands.
  assert.equal(blank("cat <<EOF-X\nit's\nEOF-X\nnpm ci\n"), "cat <<EOF-X\nnpm ci\n");
  assert.equal(blank("cat <<\\EOF\nit's\nEOF\nnpm ci\n"), "cat <<\\EOF\nnpm ci\n");
  assert.equal(blank("x=$'it\\'s'\nnpm ci"), "x=''\nnpm ci");
  assert.match(blank("x=$(case a in a) echo;; esac)\ny='q'\nnpm ci"), /\ny=''\nnpm ci$/);
  assert.match(blank("it's\nnpm ci"), /\nnpm ci$/);
  assert.equal(blank('read -r a <<<"x"\nnpm ci\n'), 'read -r a <<<""\nnpm ci\n');
  assert.equal(blank('x="$(echo case)"\ny="a b"\nnpm ci\n'), 'x="$(echo case)"\ny=""\nnpm ci\n');
  // Quotes inside ${x:-"..."} do not end the outer string.
  assert.equal(blank('msg="${1:-"npm is not set up"}"\nz'), 'msg=""\nz');
  assert.equal(blank(`echo "\${1:-don't}"\nnpm ci\n`), 'echo ""\nnpm ci\n');
  assert.equal(blank('v="${NODE:-$(npm ci)} x"'), 'v="$(npm ci)"');
  assert.equal(blank('echo "${x:-{}" ; npm ci "a b"\nnode x'), 'echo "" ; npm ci ""\nnode x');
  assert.equal(blank('echo "${{ contains(x, \'"\') }}"\nnpm ci\n'), 'echo ""\nnpm ci\n');
  assert.deepEqual(scriptCalls('r="${X:-$(bash .github-workflows-src/scripts/n.sh)}"'), ["n.sh"]);
  assert.equal(blank("mask=$((1<<3))\nnpm ci"), "mask=$((1<<3))\nnpm ci");
  assert.equal(blank("x=$(( a << b ))\n(( y <<= 1 ))\nz=\"$((c << d))\"\nnpm ci"), 'x=$(( a << b ))\n(( y <<= 1 ))\nz="$((c << d))"\nnpm ci');
  // A backslash-newline in a quoted heredoc body is not a continuation.
  assert.equal(blank("cat <<'EOF'\nfoo \\\nEOF\nnpm ci\n"), "cat <<'EOF'\nnpm ci\n");
  // An unquoted heredoc body still runs its $( ) parts.
  assert.equal(blank("cat <<EOF > f\nv=$(node -v) `npx x`\nEOF\n"), "cat <<EOF > f\n$(node -v)\n`npx x`\n");
  assert.equal(blank("cat <<\\EOF\n$(node -v)\nEOF\n"), "cat <<\\EOF\n");
  assert.equal(blank("cat <<EOF\r\nx\r\nEOF\r\nnpm ci\r\n"), "cat <<EOF\nnpm ci\n");
  assert.equal(blank('bash -c "npm ci"; python3 -c \'npm x\''), 'bash -c "npm ci"; python3 -c \'\'');
  assert.equal(stripScript('a "b c" "d/e.sh"', { blankQuotes: "prose" }), 'a "" "d/e.sh"');
});

test("scriptCalls finds this repo's scripts run with bash, sh, source or .", () => {
  const src = ".github-workflows-src/scripts";
  assert.deepEqual(scriptCalls(`bash ${src}/npm-publish.sh`), ["npm-publish.sh"]);
  assert.deepEqual(scriptCalls(`bash "\${GITHUB_WORKSPACE}/${src}/a.sh" x`), ["a.sh"]);
  assert.deepEqual(scriptCalls(`bash "\${REPO_ROOT}/scripts/a.sh"\nout="$(bash ${src}/b.sh)"`), ["a.sh", "b.sh"]);
  assert.deepEqual(scriptCalls('bash "$(cd "${GITHUB_ACTION_PATH}/../.." && pwd)/scripts/a.sh"'), ["a.sh"]);
  assert.deepEqual(scriptCalls('bash "${GITHUB_ACTION_PATH}/../../scripts/a.sh"'), ["a.sh"]);
  assert.deepEqual(scriptCalls('out="$(bash "${RUNNER_TEMP}/github-workflows-src/scripts/a.sh")"'), ["a.sh"]);
  assert.deepEqual(scriptCalls(`X=1 sh ${src}/a.sh; source ${src}/b.sh; . ${src}/c.sh`), ["a.sh", "b.sh", "c.sh"]);
  assert.deepEqual(scriptCalls(`if bash ${src}/a.sh; then bash ${src}/b.sh; fi`), ["a.sh", "b.sh"]);
  assert.deepEqual(scriptCalls(`bash -euo pipefail ${src}/a.sh`), ["a.sh"]);
  assert.deepEqual(scriptCalls(`bash --noprofile --norc -eo pipefail ${src}/a.sh`), ["a.sh"]);
  assert.deepEqual(scriptCalls(`sh -c "bash ${src}/a.sh"`), ["a.sh"]);
  assert.deepEqual(scriptCalls(`bash -c 'bash ${src}/b.sh'`), ["b.sh"]);
  assert.deepEqual(scriptCalls(`bash -- ${src}/a.sh`), ["a.sh"]);
  assert.deepEqual(scriptCalls(`bash \\\n  ${src}/a.sh`), ["a.sh"]);
  assert.deepEqual(scriptCalls(`{ bash ${src}/a.sh; } 2>&1 | tee log`), ["a.sh"]);
  assert.deepEqual(scriptCalls(`env A=1 bash ${src}/a.sh; sudo bash ${src}/b.sh`), ["a.sh", "b.sh"]);
  assert.deepEqual(scriptCalls(`bash -O extglob --rcfile x ${src}/a.sh`), ["a.sh"]);
  assert.deepEqual(scriptCalls('bash "${{ github.action_path }}/../../scripts/a.sh"'), ["a.sh"]);
  assert.deepEqual(scriptCalls('bash "${REPO_ROOT}"/scripts/a.sh'), ["a.sh"]);
  // The action's own folder is not the repo root.
  assert.deepEqual(scriptCalls('bash "$(cd "$GITHUB_ACTION_PATH" && pwd)/scripts/a.sh"'), []);
  // Not this repo's path (a caller's scripts/), a later argument, an
  // argument to another command, a syntax check, a comment or echo text.
  assert.deepEqual(scriptCalls("bash scripts/a.sh"), []);
  assert.deepEqual(scriptCalls("bash other/a.sh"), []);
  assert.deepEqual(scriptCalls(`bash run.sh ${src}/a.sh`), []);
  assert.deepEqual(scriptCalls(`shellcheck -s bash ${src}/a.sh`), []);
  assert.deepEqual(scriptCalls(`git add . ${src}/a.sh`), []);
  assert.deepEqual(scriptCalls(`bash -n ${src}/a.sh`), []);
  assert.deepEqual(scriptCalls(`true # bash ${src}/a.sh`), []);
  assert.deepEqual(scriptCalls(`echo "bash ${src}/a.sh"`), []);
  assert.deepEqual(scriptCalls(`msg="run bash ${src}/a.sh to retry"; echo "$msg"`), []);
  assert.deepEqual(scriptCalls(`cat ./${src}/a.sh`), []);
  // In a script only a sibling is followed: through its own directory or a
  // variable it sets from it (as release-plan.sh and setup-pnpm-node-resolve.sh do).
  assert.deepEqual(scriptCalls('source "$(dirname "${BASH_SOURCE[0]}")/w.sh"', true), ["w.sh"]);
  assert.deepEqual(scriptCalls('source "$(dirname "$0")"/w.sh; . "${BASH_SOURCE%/*}/m.sh"', true), ["w.sh", "m.sh"]);
  const dirs = 'SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"\nrepo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"\n';
  assert.deepEqual(scriptCalls(`${dirs}r="$(bash "\${SCRIPTS}/n.sh")"\nsource "\${repo_root}/scripts/m.sh"`, true), ["n.sh", "m.sh"]);
  // Not a variable it did not set from its own directory, the wrong level,
  // a bare path (the caller's cwd), a temp or system path.
  assert.deepEqual(scriptCalls('bash "${app_dir}/scripts/n.sh"; bash "${SCRIPTS}/n.sh"', true), []);
  assert.deepEqual(scriptCalls(`${dirs}bash "\${SCRIPTS}/scripts/n.sh"; bash "\${repo_root}/n.sh"`, true), []);
  assert.deepEqual(scriptCalls("bash scripts/n.sh; bash n2.sh", true), []);
  assert.deepEqual(scriptCalls('a=1; D="$(dirname "$0")"\nbash "$a/x.sh"; bash "$D/y.sh"', true), ["y.sh"]);
  assert.deepEqual(
    scriptCalls('LIB="$(cd "$(dirname "$0")/lib" && pwd)"\nTOP="$(cd "$(dirname "$0")/../.." && pwd)"\nbash "$LIB/x.sh"; bash "$TOP/scripts/y.sh"', true),
    [],
  );
  assert.deepEqual(scriptCalls('bash "$tmp/bin/n.sh"; bash /usr/bin/n.sh; bash "${TMPDIR}/n.sh"', true), []);
});

test("a step that runs a repo script that runs node counts as running node", () => {
  const root = scriptRoot({
    "pub.sh": '#!/usr/bin/env bash\n# npm publish below\nfail() { echo "npm: $1"; }\nfail "npm is not set up"\nregistry="$(npm config get registry)"\n',
    "guard.sh": "#!/usr/bin/env bash\npython3 - <<'PY'\nprint('pnpm install')\nPY\nprintf 'node %s\\n' x\n",
    "outer.sh": 'source "$(dirname "${BASH_SOURCE[0]}")/inner.sh"\n',
    "inner.sh": "corepack enable\n",
    "loop.sh": 'bash "$(dirname "$0")/loop.sh"\n',
    "lookup.sh": 'if ! command -v npm >/dev/null; then exit 1; fi\ntype -P node; which pnpm; hash npx\n[ "$1" != npm ] && [[ "$t" == node ]]\n',
  });
  assert.equal(scriptNodeCommand("pub.sh", root), "npm (in scripts/pub.sh)");
  assert.equal(scriptNodeCommand("guard.sh", root), null);
  assert.equal(scriptNodeCommand("outer.sh", root), "corepack (in scripts/inner.sh) (in scripts/outer.sh)");
  assert.equal(scriptNodeCommand("loop.sh", root), null);
  assert.equal(scriptNodeCommand("lookup.sh", root), null);
  writeFileSync(join(root, "scripts", "cmp.sh"), '[ "$want" != "$(node --version)" ] && exit 1\n');
  assert.equal(scriptNodeCommand("cmp.sh", root), "node (in scripts/cmp.sh)");
  assert.equal(scriptNodeCommand("missing.sh", root), null);
  assert.equal(
    runNodeCommand("bash .github-workflows-src/scripts/guard.sh\nbash .github-workflows-src/scripts/pub.sh", root),
    "npm (in scripts/pub.sh)",
  );
  // Without root the script is not read.
  assert.equal(runNodeCommand("bash .github-workflows-src/scripts/pub.sh"), null);
  const w = wf([
    { name: "Publish", run: "bash .github-workflows-src/scripts/pub.sh" },
    { uses: SETUP },
    { name: "Again", run: "bash .github-workflows-src/scripts/pub.sh" },
  ]);
  assert.deepEqual(nodeBeforeSetup(w, root), [{ job: "j", step: "Publish", command: "npm (in scripts/pub.sh)" }]);
  // A composite step that calls the script through REPO_ROOT.
  mkdirSync(join(root, "actions", "pub"), { recursive: true });
  writeFileSync(
    join(root, "actions", "pub", "action.yml"),
    'runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: bash "${REPO_ROOT}/scripts/pub.sh"\n',
  );
  assert.deepEqual(nodeBeforeSetup(wf([{ name: "P", uses: "./actions/pub" }]), root), [
    { job: "j", step: "P", command: "npm (in scripts/pub.sh) (in actions/pub)" },
  ]);
});

test("remote refs to this repo's actions are read as the local action", () => {
  const w = wf([{ name: "Config", uses: "singleton-sd/.github/actions/app-config-read@v1" }]);
  assert.deepEqual(nodeBeforeSetup(w, ROOT), [{ job: "j", step: "Config", command: "node (in actions/app-config-read)" }]);
  assert.deepEqual(nodeBeforeSetup(wf([{ uses: SETUP }, { uses: "singleton-sd/.github/actions/app-config-read@v1" }]), ROOT), []);
  // npm-publish runs npm through scripts/npm-publish.sh.
  assert.deepEqual(nodeBeforeSetup(wf([{ name: "Pub", uses: "singleton-sd/.github/actions/npm-publish@v1.2.3" }]), ROOT), [
    { job: "j", step: "Pub", command: "npm (in scripts/npm-publish.sh) (in actions/npm-publish)" },
  ]);
  // A ref with a / and the owner in another case are read the same way.
  assert.equal(nodeBeforeSetup(wf([{ uses: "singleton-sd/.github/actions/app-config-read@release/v1" }]), ROOT).length, 1);
  assert.equal(nodeBeforeSetup(wf([{ uses: "Singleton-SD/.github/actions/app-config-read@v1" }]), ROOT).length, 1);
  // Another owner's or repo's action is not this repo's.
  assert.deepEqual(nodeBeforeSetup(wf([{ uses: "other/.github/actions/app-config-read@v1" }]), ROOT), []);
  assert.deepEqual(nodeBeforeSetup(wf([{ uses: "singleton-sd/.github/actions/app-config-read" }]), ROOT), []);
  // A remote composite that sets Node up itself counts as a setup.
  const root = mkdtempSync(join(tmpdir(), "node-setup-remote-"));
  mkdirSync(join(root, "actions", "selfsetup"), { recursive: true });
  writeFileSync(join(root, "actions", "selfsetup", "action.yml"), `runs:\n  using: composite\n  steps:\n    - uses: ${SETUP}\n`);
  assert.deepEqual(nodeBeforeSetup(wf([{ uses: "singleton-sd/.github/actions/selfsetup@v1" }, { run: "node a" }]), root), []);
});

test("CLI fails on a shared step that runs npm-publish.sh or app-config-read@v1 before setup", () => {
  const dir = mkdtempSync(join(tmpdir(), "node-setup-137-"));
  const file = join(dir, "w.yml");
  const job = (step) => `on:\n  workflow_call: {}\njobs:\n  j:\n    runs-on: x\n    steps:\n${step}`;
  writeFileSync(file, job("      - run: bash .github-workflows-src/scripts/npm-publish.sh\n"));
  assert.equal(main(["--root", ROOT, file]), 1);
  writeFileSync(file, job("      - uses: singleton-sd/.github/actions/app-config-read@v1\n"));
  assert.equal(main(["--root", ROOT, file]), 1);
  writeFileSync(file, job(`      - uses: ${SETUP}\n      - run: bash .github-workflows-src/scripts/npm-publish.sh\n`));
  assert.equal(main(["--root", ROOT, file]), 0);
});

test("isShared: workflow_call workflows except self-*", () => {
  assert.ok(isShared(".github/workflows/autofix.yml", { on: { workflow_call: {} } }));
  assert.ok(isShared("a.yml", { true: { workflow_call: null } }));
  assert.ok(!isShared(".github/workflows/self-ci.yml", { on: { workflow_call: {} } }));
  assert.ok(!isShared("a.yml", { on: { push: {} } }));
});

test("CLI fails on a workflow that runs node before setup", () => {
  const root = mkdtempSync(join(tmpdir(), "node-setup-cli-"));
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  writeFileSync(
    join(root, ".github", "workflows", "w.yml"),
    "on:\n  workflow_call: {}\njobs:\n  j:\n    runs-on: x\n    steps:\n      - run: node a.mjs\n",
  );
  assert.equal(main(["--root", root]), 1);
  writeFileSync(
    join(root, ".github", "workflows", "w.yml"),
    `on:\n  workflow_call: {}\njobs:\n  j:\n    runs-on: x\n    steps:\n      - uses: ${SETUP}\n      - run: node a.mjs\n`,
  );
  assert.equal(main(["--root", root]), 0);
});

test("autofix.yml sets up Node before every node step, in fix and push", () => {
  const workflow = loadYaml(readFileSync(join(ROOT, ".github", "workflows", "autofix.yml"), "utf8"));
  assert.deepEqual(nodeBeforeSetup(workflow, ROOT), []);
  for (const job of ["fix", "push"]) {
    const steps = workflow.jobs[job].steps;
    const setup = steps.findIndex((s) => isNodeSetup(s));
    const firstNode = steps.findIndex((s) => typeof s.run === "string" && nodeCommand(s.run));
    assert.ok(setup >= 0 && setup < firstNode, `${job}: setup ${setup}, first node ${firstNode}`);
    // Before any caller checkout, and with no package-manager cache.
    const callerCheckout = steps.findIndex((s) => s.with?.path === "caller");
    assert.ok(setup < callerCheckout, `${job}: setup must come before the caller checkout`);
    assert.equal(steps[setup].with?.["package-manager-cache"], false);
    assert.equal(steps[setup].with?.cache, undefined);
  }
  const fix = workflow.jobs.fix.steps;
  const gate = fix.findIndex((s) => s.id === "gate");
  assert.ok(fix.findIndex((s) => s.with?.path === "caller") > gate, "the gate still runs before the caller checkout");
});

test("no shared workflow runs node before setup", () => {
  const dir = join(ROOT, ".github", "workflows");
  const found = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".yml"))) {
    const rel = `.github/workflows/${name}`;
    const workflow = loadYaml(readFileSync(join(dir, name), "utf8"));
    if (!isShared(rel, workflow)) continue;
    for (const v of nodeBeforeSetup(workflow, ROOT)) found.push(`${rel} ${v.job} ${v.step}`);
  }
  assert.deepEqual(found, []);
});
