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
  commandStarts,
  isNodeSetup,
  isShared,
  main,
  nodeBeforeSetup,
  nodeCommand,
  runNodeCommand,
  scriptCalls,
  scriptNodeCommand,
  stripComment,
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

test("commandStarts reads only the start of each command", () => {
  assert.deepEqual(commandStarts("a # node\nb"), ["a ", "b"]);
  assert.deepEqual(commandStarts("  x; y && z || w | v & u"), ["x; y && z || w | v & u", "y && z || w | v & u", "z || w | v & u", "w | v & u", "v & u"]);
  assert.deepEqual(commandStarts("if a; then b; else c; fi\nwhile d; do e; done"), [
    "if a; then b; else c; fi",
    "b; else c; fi",
    "c; fi",
    "fi",
    "while d; do e; done",
    "e; done",
    "done",
  ]);
  assert.deepEqual(commandStarts("then\n  npm ci\ndo npm x"), ["npm ci", "npm x"]);
  // Not after a closing quote, inside quotes, $( ), backticks, ( ) or [[ ]].
  assert.deepEqual(commandStarts(`cp "$f" . x; echo 'a; b' "c && d" $(e; f) \`g; h\` (i; j)`), [
    `cp "$f" . x; echo 'a; b' "c && d" $(e; f) \`g; h\` (i; j)`,
    `echo 'a; b' "c && d" $(e; f) \`g; h\` (i; j)`,
  ]);
  assert.deepEqual(commandStarts("[[ a || b ]] && c"), ["[[ a || b ]] && c", "c"]);
  // A subshell's own lines are read; an array's are not.
  assert.deepEqual(commandStarts("(\n  cd x\n  npm pack\n)\na=(\n  npm\n)\nb"), ["(", "cd x", "npm pack", ")", "b"]);
  // Heredoc bodies are skipped, with any tag form; a here-string is not one.
  assert.deepEqual(commandStarts("cat <<'PY'\nnpm x\nPY\nnode y"), ["cat <<'PY'", "node y"]);
  assert.deepEqual(commandStarts("cat <<-EOF\n\tnpm x\n\tEOF\nz"), ["cat <<-EOF", "z"]);
  assert.deepEqual(commandStarts("cat <<\\EOF-X\nnpm\nEOF-X\nz"), ["cat <<\\EOF-X", "z"]);
  assert.deepEqual(commandStarts('cat <<"E" >f\nnpm\nE\nz'), ['cat <<"E" >f', "z"]);
  assert.deepEqual(commandStarts("x <<< node\ny"), ["x <<< node", "y"]);
  assert.deepEqual(commandStarts("cat <<EOF\r\nnpm\r\nEOF\r\nz\r\n"), ["cat <<EOF", "z"]);
  // A heredoc tag it cannot read ends the reading.
  assert.deepEqual(commandStarts('a\ncat <<"$t"\nnpm ci\n$t\nnpm x'), ["a"]);
  // Arithmetic << is a shift, not a heredoc.
  assert.deepEqual(commandStarts("m=$((1<<3))\n(( y <<= 1 ))\nz"), ["m=$((1<<3))", "(( y <<= 1 ))", "z"]);
  // A line that starts inside, or leaves open, a string or $( ) gives nothing.
  assert.deepEqual(commandStarts("a='x\nnpm ci\n'\nb"), ["b"]);
  assert.deepEqual(commandStarts('v="$(\nnpm ci\n)"\nb'), ["b"]);
  assert.deepEqual(commandStarts("python3 -c '\nnpm = 1\n'\nb"), ["b"]);
  // A line continuation joins lines; quoting rules hold across ${ } and $'...'.
  assert.deepEqual(commandStarts("a \\\n  b; c"), ["a    b; c", "c"]);
  assert.deepEqual(commandStarts('msg="${1:-"npm is not set up"}"\nx=$\'it\\\'s\'\nz'), ['msg="${1:-"npm is not set up"}"', "x=$'it\\'s'", "z"]);
  assert.deepEqual(commandStarts("echo ${#a} a#b # c"), ["echo ${#a} a#b "]);
});

test("scriptCalls follows only bash, sh, source, . or ./ and a literal repo path", () => {
  const src = ".github-workflows-src/scripts";
  assert.deepEqual(scriptCalls(`bash ${src}/npm-publish.sh`), ["npm-publish.sh"]);
  assert.deepEqual(scriptCalls(`bash "\${GITHUB_WORKSPACE}/${src}/a.sh" x`), ["a.sh"]);
  assert.deepEqual(scriptCalls(`bash \${{ github.workspace }}/${src}/a.sh`), ["a.sh"]);
  assert.deepEqual(scriptCalls(`bash "\${REPO_ROOT}/scripts/a.sh"\nbash $REPO_ROOT/scripts/b.sh`), ["a.sh", "b.sh"]);
  assert.deepEqual(scriptCalls('bash "$(cd "${GITHUB_ACTION_PATH}/../.." && pwd)/scripts/a.sh"'), ["a.sh"]);
  assert.deepEqual(scriptCalls('bash "${GITHUB_ACTION_PATH}/../../scripts/a.sh"'), ["a.sh"]);
  assert.deepEqual(scriptCalls('bash "${{ github.action_path }}/../../scripts/a.sh"'), ["a.sh"]);
  assert.deepEqual(scriptCalls('bash "${RUNNER_TEMP}/github-workflows-src/scripts/a.sh"'), ["a.sh"]);
  assert.deepEqual(scriptCalls('bash "${REPO_ROOT}"/scripts/a.sh'), ["a.sh"]);
  assert.deepEqual(scriptCalls(`sh ${src}/a.sh; source ${src}/b.sh && . ${src}/c.sh || ./${src}/d.sh`), ["a.sh", "b.sh", "c.sh", "d.sh"]);
  assert.deepEqual(scriptCalls(`if true; then bash ${src}/a.sh; else bash ${src}/b.sh; fi`), ["a.sh", "b.sh"]);
  assert.deepEqual(scriptCalls(`for x in y; do bash ${src}/a.sh; done | tee log`), ["a.sh"]);
  assert.deepEqual(scriptCalls(`bash \\\n  ${src}/a.sh`), ["a.sh"]);
  // The action's own folder is not the repo root; other paths are not this repo's.
  assert.deepEqual(scriptCalls('bash "$(cd "$GITHUB_ACTION_PATH" && pwd)/scripts/a.sh"'), []);
  assert.deepEqual(scriptCalls("bash scripts/a.sh; bash other/a.sh; bash x/.github-workflows-src/scripts/a.sh"), []);
  // Round 2 (#160): a . after a closing quote is an argument, not source.
  assert.deepEqual(scriptCalls(`cp "$f" . ${src}/npm-publish.sh`), []);
  assert.deepEqual(scriptCalls(`git commit -m 'fix' . ${src}/a.sh`), []);
  // Not followed, and listed in the header: an absolute-path interpreter, a
  // wrapper, shell options, a VAR=value prefix, a ../ path, $( ), bash -c.
  assert.deepEqual(scriptCalls(`/bin/bash ${src}/npm-publish.sh`), []);
  assert.deepEqual(scriptCalls(`timeout 60 bash ${src}/a.sh; sudo -E bash ${src}/a.sh; env A=1 bash ${src}/a.sh`), []);
  assert.deepEqual(scriptCalls(`bash -euo pipefail ${src}/a.sh; X=1 bash ${src}/a.sh; if bash ${src}/a.sh; then :; fi`), []);
  assert.deepEqual(scriptCalls("bash ../../scripts/npm-publish.sh"), []);
  assert.deepEqual(scriptCalls(`out="$(bash ${src}/b.sh)"; sh -c "bash ${src}/a.sh"; { bash ${src}/c.sh; }`), []);
  // A later argument, an argument to another command, a comment, echo text.
  assert.deepEqual(scriptCalls(`bash run.sh ${src}/a.sh; shellcheck -s bash ${src}/a.sh; git add . ${src}/a.sh`), []);
  assert.deepEqual(scriptCalls(`true # bash ${src}/a.sh\necho "bash ${src}/a.sh"; cat ./${src}/a.sh`), []);
  assert.deepEqual(scriptCalls(`msg="run bash ${src}/a.sh to retry"; echo "$msg"`), []);
  assert.deepEqual(scriptCalls(`bash ${src}/a.sh.bak; bash ${src}/a.sh"x"`), []);
  // In a script only a sibling is followed: through its own directory or a
  // variable it sets from it (as release-plan.sh and setup-pnpm-node-resolve.sh do).
  assert.deepEqual(scriptCalls('source "$(dirname "${BASH_SOURCE[0]}")/w.sh"', true), ["w.sh"]);
  assert.deepEqual(scriptCalls('source "$(dirname "$0")"/w.sh; . "${BASH_SOURCE%/*}/m.sh"', true), ["w.sh", "m.sh"]);
  const dirs = 'SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"\nrepo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"\n';
  assert.deepEqual(scriptCalls(`${dirs}bash "\${SCRIPTS}/n.sh"\nsource "\${repo_root}/scripts/m.sh"`, true), ["n.sh", "m.sh"]);
  assert.deepEqual(scriptCalls(`${dirs}r="$(bash "\${SCRIPTS}/n.sh")"`, true), []);
  // Not a variable it did not set from its own directory, the wrong level,
  // a bare path (the caller's cwd), a temp or system path, ./ in a script.
  assert.deepEqual(scriptCalls('bash "${app_dir}/scripts/n.sh"; bash "${SCRIPTS}/n.sh"', true), []);
  assert.deepEqual(scriptCalls(`${dirs}bash "\${SCRIPTS}/scripts/n.sh"; bash "\${repo_root}/n.sh"`, true), []);
  assert.deepEqual(scriptCalls("bash scripts/n.sh; bash n2.sh; ./n3.sh", true), []);
  assert.deepEqual(scriptCalls('a=1; D="$(dirname "$0")"\nbash "$a/x.sh"; bash "$D/y.sh"', true), ["y.sh"]);
  assert.deepEqual(
    scriptCalls('LIB="$(cd "$(dirname "$0")/lib" && pwd)"\nTOP="$(cd "$(dirname "$0")/../.." && pwd)"\nbash "$LIB/x.sh"; bash "$TOP/scripts/y.sh"', true),
    [],
  );
  assert.deepEqual(scriptCalls('bash "$tmp/bin/n.sh"; bash /usr/bin/n.sh; bash "${TMPDIR}/n.sh"', true), []);
});

test("a step that runs a repo script that runs node counts as running node", () => {
  const root = scriptRoot({
    "pub.sh": '#!/usr/bin/env bash\n# npm publish below\nfail() { echo "npm: $1"; }\nfail "npm is not set up"\nif [ -n "$x" ]; then\n  npm publish "$t"\nfi\n',
    "guard.sh": "#!/usr/bin/env bash\npython3 - <<'PY'\nprint('pnpm install')\nPY\nprintf 'node %s\\n' x\n",
    "outer.sh": 'source "$(dirname "${BASH_SOURCE[0]}")/inner.sh"\n',
    "inner.sh": "corepack enable\n",
    "loop.sh": 'bash "$(dirname "$0")/loop.sh"\n',
    "lookup.sh": 'if ! command -v npm >/dev/null; then exit 1; fi\ntype -P node; which pnpm; hash npx\n[ "$1" != npm ] && [[ "$t" == node ]]\nnpm() { :; }\nnode () { :; }\n',
    // Round 2 (#160) case 1: a case word inside $( ) does not flip what follows.
    "case.sh": 'label="$(echo case $x in use)"\nfail "npm is not on PATH"\n',
    // Round 2 case 4: $( ) in a heredoc body is not read (listed in the header).
    "heredoc.sh": 'cat > out.json <<EOF\n{"version": "$(node -p "require(\'./package.json\').version")"}\nEOF\n',
    "subst.sh": 'registry="$(npm config get registry)"\n[ "$want" != "$(node --version)" ] && exit 1\ntimeout 9 npm ci\n',
  });
  assert.equal(scriptNodeCommand("pub.sh", root), "npm (in scripts/pub.sh)");
  assert.equal(scriptNodeCommand("guard.sh", root), null);
  assert.equal(scriptNodeCommand("outer.sh", root), "corepack (in scripts/inner.sh) (in scripts/outer.sh)");
  assert.equal(scriptNodeCommand("loop.sh", root), null);
  assert.equal(scriptNodeCommand("lookup.sh", root), null);
  assert.equal(scriptNodeCommand("case.sh", root), null);
  assert.equal(scriptNodeCommand("heredoc.sh", root), null);
  assert.equal(scriptNodeCommand("subst.sh", root), null);
  assert.equal(scriptNodeCommand("missing.sh", root), null);
  assert.equal(
    runNodeCommand("bash .github-workflows-src/scripts/guard.sh\nbash .github-workflows-src/scripts/pub.sh", root),
    "npm (in scripts/pub.sh)",
  );
  // Round 2 case 2: the quoted argument then . path is not a script run.
  assert.equal(runNodeCommand('cp "$f" . .github-workflows-src/scripts/pub.sh', root), null);
  // Round 2 case 3: an absolute-path interpreter, a wrapper or a ../ path
  // is not followed (listed in the header).
  assert.equal(runNodeCommand("/bin/bash .github-workflows-src/scripts/pub.sh", root), null);
  assert.equal(runNodeCommand("timeout 60 bash .github-workflows-src/scripts/pub.sh", root), null);
  assert.equal(runNodeCommand("bash ../../scripts/pub.sh", root), null);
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
