#!/usr/bin/env node
// .github#133: a step that runs Node before actions/setup-node in its job
// fails on the singleton-home-1 runners (Node is in the tool cache only).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
  shellKind,
  stripComment,
} from "./check-node-setup.mjs";
import { runnerCommands } from "./workflow-command.mjs";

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
  // >| is a redirection: its target is a file name, not a command (#160 round 4).
  assert.equal(nodeCommand("echo x >| npm"), null);
  assert.equal(nodeCommand("echo x >|npm"), null);
  assert.equal(nodeCommand("echo x >| out | npm ci"), "npm");
  assert.equal(nodeCommand("echo x \\>| npm ci"), "npm");
  assert.equal(nodeCommand("echo a\\\\>| npm"), null);
  assert.equal(nodeCommand("echo x &> npm; echo y &>> node; echo z 2>&1 npm; echo w <&3 npm"), null);
  assert.equal(nodeCommand("echo x >> npm; echo y < npm"), null);
  assert.equal(nodeCommand("echo x |& npm ci"), "npm");
  assert.equal(nodeCommand("make & npm ci"), "npm");
  // A direct run step: a redirection target is not a command, a pipe is.
  assert.deepEqual(nodeBeforeSetup(wf([{ run: "echo x >| npm\necho y &> node" }])), []);
  assert.deepEqual(nodeBeforeSetup(wf([{ name: "P", run: "echo x >| out | npm ci" }])), [{ job: "j", step: "P", command: "npm" }]);
  assert.deepEqual(nodeBeforeSetup(wf([{ run: "echo x >| npm" }])), []);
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
  // A line with [[ or ]] (a test or a regex) is not read.
  assert.deepEqual(commandStarts("[[ a || b ]] && c\nif [[ $l =~ [[:space:]]npm|pnpm ]]; then :; fi\n([[ a || npm == b ]])\nd"), ["d"]);
  // POSIX [[:class:]] in a ${var//[[:space:],]/} expansion is not a [[ test.
  assert.ok(commandStarts('if [ -n "${X//[[:space:],]/}" ]; then\nnode a\nfi').some((c) => /^\s*node a/.test(c)));
  assert.deepEqual(commandStarts("if [[ -n $a ||\n  npm == $b ]]; then :; fi\ne"), ["e"]);
  assert.deepEqual(commandStarts('if [[ -n "$a" ||\n      npm == "$b" ||\n      -z "$c" ]]; then :; fi\ne'), ["e"]);
  // A function definition and its body are not read, up to the } line that closes it.
  assert.deepEqual(
    commandStarts("f() {\n  echo }\n  foo ||{ :; }\n  case $x in\n    }) : ;;\n  esac\n  if x; then {\n    a\n  }\n  fi\n  npm ci\n}\nb"),
    ["b"],
  );
  assert.deepEqual(commandStarts("f() { case $x in a) :;; esac; npm ci; }\nset -e; g() {\n  npm x\n}\nf+g() {\n  npm y\n}\nc"), ["c"]);
  assert.deepEqual(commandStarts("f()\n{\n  npm a\n}\ng()\n(\n  npm b\n)\nh() (\n  npm c\n)\nfunction k {\n  npm d\n}\nz"), ["z"]);
  assert.deepEqual(commandStarts('f() (\n  case "$1" in\n    a) : ;;\n  esac\n  npm test\n)\ng()\n(\n  case "$1" in\n    a) : ;;\n  esac\n  npm test\n)\nz'), ["z"]);
  assert.deepEqual(commandStarts("g()\n(\n  args=(\n    --foo\n  )\n  v=$(\n    x\n  )\n  npm ci\n)\nh() {\n  echo ${X:-\n}\n  npm ci\n}\nz"), ["z"]);
  // A command inside a ( ) on the line of its ) is not read (it may be a
  // case pattern); a subshell's other lines are.
  assert.deepEqual(commandStarts("( cd x; npm ci )\ncd x && (npm ci)\nfunction setup() {\n  :\n}\nnpm x"), ["( cd x; npm ci )", "cd x && (npm ci)", "(npm ci)", "npm x"]);
  assert.deepEqual(commandStarts('(\n  case "$pm" in\n    node | bun) echo js ;;\n    (yarn | npm ) : ;;\n  esac\n)\nz'), ["(", 'case "$pm" in', ";", "(yarn | npm ) : ;;", ";", "esac", "z"]);
  // A subshell's own lines are read; an array's are not.
  assert.deepEqual(commandStarts("(\n  cd x\n  npm pack\n)\na=(\n  npm\n)\nb"), ["(", "cd x", "npm pack", "b"]);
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
  assert.deepEqual(scriptCalls('bash "${RUNNER_TEMP}/github-workflows-src/scripts/a.sh"'), ["a.sh"]);
  // In a composite: GITHUB_ACTION_PATH/../.., or REPO_ROOT set from it in the same step.
  const setRoot = 'REPO_ROOT="$(cd "${GITHUB_ACTION_PATH}/../.." && pwd)"\n';
  assert.deepEqual(scriptCalls(`${setRoot}bash "\${REPO_ROOT}/scripts/a.sh"\nbash $REPO_ROOT/scripts/b.sh`, "composite"), ["a.sh", "b.sh"]);
  assert.deepEqual(scriptCalls(`${setRoot}bash "\${REPO_ROOT}"/scripts/a.sh`, "composite"), ["a.sh"]);
  assert.deepEqual(scriptCalls('bash "$(cd "${GITHUB_ACTION_PATH}/../.." && pwd)/scripts/a.sh"', "composite"), ["a.sh"]);
  assert.deepEqual(scriptCalls('bash "${GITHUB_ACTION_PATH}/../../scripts/a.sh"', "composite"), ["a.sh"]);
  assert.deepEqual(scriptCalls('bash "${{ github.action_path }}/../../scripts/a.sh"', "composite"), ["a.sh"]);
  assert.deepEqual(scriptCalls('bash --noprofile --norc "${GITHUB_ACTION_PATH}/../../scripts/a.sh"', "composite"), ["a.sh"]);
  assert.deepEqual(scriptCalls('exec bash --noprofile --norc "${GITHUB_ACTION_PATH}/../../scripts/a.sh"', "composite"), ["a.sh"]);
  assert.deepEqual(scriptCalls('bash --norc --noprofile "${GITHUB_ACTION_PATH}/../../scripts/a.sh"', "composite"), ["a.sh"]);
  assert.deepEqual(scriptCalls('bash --noprofile "${GITHUB_ACTION_PATH}/../../scripts/a.sh"', "composite"), ["a.sh"]);
  assert.deepEqual(scriptCalls('bash --noprofile --norc -e "${GITHUB_ACTION_PATH}/../../scripts/a.sh"', "composite"), []);
  // Round 3 (#160): REPO_ROOT not set from GITHUB_ACTION_PATH in the step,
  // set again, or in a workflow step (it may be the caller's tree), and the
  // action paths in a workflow step, are not followed.
  assert.deepEqual(scriptCalls('bash "${REPO_ROOT}/scripts/a.sh"', "composite"), []);
  assert.deepEqual(scriptCalls(`${setRoot}REPO_ROOT="$1"\nbash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), []);
  assert.deepEqual(scriptCalls(`${setRoot}bash "\${REPO_ROOT}/a.sh"; bash .github-workflows-src/scripts/b.sh`, "composite"), []);
  assert.deepEqual(scriptCalls(`${setRoot}bash "\${REPO_ROOT}/scripts/a.sh"`), []);
  assert.deepEqual(scriptCalls(`${setRoot}source ./ci/env.sh\nbash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), []);
  // Round 3: set in a branch, a subshell, after && or in a function; a
  // source on a dropped line or in a function before the set.
  assert.deepEqual(scriptCalls('if [ -z "${REPO_ROOT:-}" ]; then REPO_ROOT="$(cd "${GITHUB_ACTION_PATH}/../.." && pwd)"; fi\nbash "${REPO_ROOT}/scripts/a.sh"', "composite"), []);
  assert.deepEqual(scriptCalls(`(\n  ${setRoot})\nbash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), []);
  assert.deepEqual(scriptCalls(`true &&\n${setRoot}bash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), []);
  assert.deepEqual(scriptCalls(`if x; then\n  ${setRoot}fi\nbash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), []);
  assert.deepEqual(scriptCalls(`true &&\n  # only in CI\n\n${setRoot}bash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), []);
  assert.deepEqual(scriptCalls(`if x; then log() { :; }\n  ${setRoot}fi\nbash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), []);
  assert.deepEqual(scriptCalls(`case $s in\n  done|fi)\n    ${setRoot}    ;;\nesac\nbash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), []);
  assert.deepEqual(scriptCalls(`case $s in\n  done )\n    ${setRoot}    ;;\nesac\nbash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), []);
  assert.deepEqual(scriptCalls(`if x; then\n  for((i=0;i<3;i++)); do :; done\n  ${setRoot}fi\nbash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), []);
  assert.deepEqual(scriptCalls(`log() { :; }\n${setRoot}bash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), ["a.sh"]);
  assert.deepEqual(scriptCalls(`  ${setRoot}bash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), []);
  assert.deepEqual(scriptCalls(`if ! { true; }; then\n${setRoot}fi\nbash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), []);
  assert.deepEqual(scriptCalls(`coproc {\n${setRoot}}\nbash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), []);
  assert.deepEqual(scriptCalls(`(\ncase "$x" in\na) : ;;\nesac\n${setRoot})\nbash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), []);
  assert.deepEqual(scriptCalls(`! if a; then\n${setRoot}fi\nbash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), []);
  assert.deepEqual(scriptCalls(`time while a; do\n${setRoot}done\nbash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), []);
  assert.deepEqual(scriptCalls(`f() { :; }; if a; then\n${setRoot}fi\nbash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), []);
  assert.deepEqual(scriptCalls(`g() {\n  :\n} && if a; then\n${setRoot}fi\nbash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), []);
  assert.deepEqual(scriptCalls(`sleep 1 & if a; then\n${setRoot}fi\nbash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), []);
  assert.deepEqual(scriptCalls(`{ true; }\n(cd x && make)\n${setRoot}bash "\${REPO_ROOT}/scripts/a.sh"`, "composite"), ["a.sh"]);
  assert.deepEqual(scriptCalls('bash "${GITHUB_ACTION_PATH}/../../scripts/a.sh"'), []);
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
  assert.deepEqual(scriptCalls('source "$(dirname "${BASH_SOURCE[0]}")/w.sh"', "script"), ["w.sh"]);
  assert.deepEqual(scriptCalls('source "$(dirname "$0")"/w.sh; . "${BASH_SOURCE%/*}/m.sh"', "script"), ["w.sh", "m.sh"]);
  const dirs = 'SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"\nrepo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"\n';
  assert.deepEqual(scriptCalls(`${dirs}bash "\${SCRIPTS}/n.sh"\nsource "\${repo_root}/scripts/m.sh"`, "script"), ["n.sh", "m.sh"]);
  assert.deepEqual(scriptCalls(`${dirs}r="$(bash "\${SCRIPTS}/n.sh")"`, "script"), []);
  // Not a variable it did not set from its own directory, the wrong level,
  // a bare path (the caller's cwd), a temp or system path, ./ in a script.
  assert.deepEqual(scriptCalls('bash "${app_dir}/scripts/n.sh"; bash "${SCRIPTS}/n.sh"', "script"), []);
  assert.deepEqual(scriptCalls(`${dirs}bash "\${SCRIPTS}/scripts/n.sh"; bash "\${repo_root}/n.sh"`, "script"), []);
  assert.deepEqual(scriptCalls("bash scripts/n.sh; bash n2.sh; ./n3.sh", "script"), []);
  assert.deepEqual(scriptCalls('a=1\nD="$(dirname "$0")"\nbash "$a/x.sh"; bash "$D/y.sh"', "script"), ["y.sh"]);
  assert.deepEqual(
    scriptCalls('LIB="$(cd "$(dirname "$0")/lib" && pwd)"\nTOP="$(cd "$(dirname "$0")/../.." && pwd)"\nbash "$LIB/x.sh"; bash "$TOP/scripts/y.sh"', "script"),
    [],
  );
  assert.deepEqual(scriptCalls('bash "$tmp/bin/n.sh"; bash /usr/bin/n.sh; bash "${TMPDIR}/n.sh"', "script"), []);
  // Round 3 (#160): a caller default (${1:-...}, as the policy checks use),
  // a second assignment, read or for: the variable may point elsewhere.
  assert.deepEqual(scriptCalls('ROOT="$(cd "${1:-$(dirname "$0")/..}" && pwd)"\nbash "$ROOT/scripts/b.sh"', "script"), []);
  assert.deepEqual(scriptCalls('D="$(dirname "$0")"\nD="$1"\nbash "$D/y.sh"', "script"), []);
  assert.deepEqual(scriptCalls('D="$(dirname "$0")"\nread -r D\nbash "$D/y.sh"\nfor D in a; do :; done', "script"), []);
  assert.deepEqual(scriptCalls('D="$(cd "$(dirname "$0")" && pwd)/lib"\nbash "$D/y.sh"', "script"), []);
  // Set only in a function, used before it is set, or after a source or eval.
  assert.deepEqual(scriptCalls('f() { local D="$(dirname "$0")"; }\nbash "$D/y.sh"', "script"), []);
  assert.deepEqual(scriptCalls('bash "$D/y.sh"\nD="$(dirname "$0")"', "script"), []);
  assert.deepEqual(scriptCalls('D="$(dirname "$0")"\nbash "$D/a.sh"\nsource ./env.sh\nbash "$D/b.sh"\neval "$x"', "script"), ["a.sh"]);
  assert.deepEqual(scriptCalls('D="$(cd "$(dirname "$0")" && pwd)"\n[[ -f env.sh ]] && source env.sh\nbash "$D/n.sh"', "script"), []);
  assert.deepEqual(scriptCalls('load() { . "$1"; }\nD="$(dirname "$0")"\nload env.sh\nbash "$D/n.sh"', "script"), []);
  // The repo's own pattern still works: set at the top, then used.
  assert.deepEqual(scriptCalls('set -euo pipefail\nD="$(dirname "$0")"\nif x; then\n  bash "$D/n.sh"\nfi', "script"), ["n.sh"]);
  for (const change of ["D+=/lib", "printf -v D x", "mapfile -t D < f", "readarray D < f", "unset D", "declare -n D=E", "D[0]=/opt", ": ${D:=/x}"]) {
    assert.deepEqual(scriptCalls(`D="$(dirname "$0")"\n${change}\nbash "$D/y.sh"`, "script"), [], change);
  }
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
    // Round 3 (#160): case patterns, [[ ]] tests and regexes, and function
    // bodies (which may never run) are not read as commands.
    "pattern.sh": 'case "$t" in\n  node | npm) echo js ;;\n  a) foo ;; npm ) bar ;;\nesac\n',
    "tests.sh": 'if [[ $pm =~ yarn|npm ]]; then echo js; fi\n[[ $pm =~ ^(yarn)|npm ]] && echo y\nif [[ -z "$x" || node == "$x" ]]; then :; fi\nwhile ! [[ a && npm == b ]]; do :; done\n',
    "fn.sh": 'bump() {\n  npm version patch\n}\nfunction pack {\n  if x; then\n    npm pack\n  fi\n}\nlater()\n{\n  node x\n}\none() { :; npm x; }\necho done\n',
    "afterfn.sh": 'f() { :; }\nnpm ci\n',
    "fn2.sh": 'set -e; bump() {\n  npm version patch\n}\ntrue && g() {\n  echo }\n  printf a }\n  [[ $x == } ]]\n  npm x\n}\n',
    "arm.sh": 'case "$t" in\n  a)\n    npm ci\n    ;;\nesac\n',
  });
  assert.equal(scriptNodeCommand("pub.sh", root), "npm (in scripts/pub.sh)");
  assert.equal(scriptNodeCommand("guard.sh", root), null);
  assert.equal(scriptNodeCommand("outer.sh", root), "corepack (in scripts/inner.sh) (in scripts/outer.sh)");
  assert.equal(scriptNodeCommand("loop.sh", root), null);
  assert.equal(scriptNodeCommand("lookup.sh", root), null);
  assert.equal(scriptNodeCommand("case.sh", root), null);
  assert.equal(scriptNodeCommand("heredoc.sh", root), null);
  assert.equal(scriptNodeCommand("subst.sh", root), null);
  assert.equal(scriptNodeCommand("pattern.sh", root), null);
  assert.equal(scriptNodeCommand("tests.sh", root), null);
  assert.equal(scriptNodeCommand("fn.sh", root), null);
  assert.equal(scriptNodeCommand("fn2.sh", root), null);
  assert.equal(scriptNodeCommand("afterfn.sh", root), "npm (in scripts/afterfn.sh)");
  // A command alone on its line in a case arm still runs, and is read.
  assert.equal(scriptNodeCommand("arm.sh", root), "npm (in scripts/arm.sh)");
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
  assert.deepEqual(nodeBeforeSetup(w, root), [{ job: "j", step: "Publish", command: "npm (in scripts/pub.sh)", warning: true }]);
  // A composite step that calls the script through REPO_ROOT.
  mkdirSync(join(root, "actions", "pub"), { recursive: true });
  writeFileSync(
    join(root, "actions", "pub", "action.yml"),
    'runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: |\n        REPO_ROOT="$(cd "${GITHUB_ACTION_PATH}/../.." && pwd)"\n        bash "${REPO_ROOT}/scripts/pub.sh"\n',
  );
  assert.deepEqual(nodeBeforeSetup(wf([{ name: "P", uses: "./actions/pub" }]), root), [
    { job: "j", step: "P", command: "npm (in scripts/pub.sh) (in actions/pub)", warning: true },
  ]);
  // Round 3: a workflow step's REPO_ROOT may be the caller's tree.
  assert.deepEqual(nodeBeforeSetup(wf([{ run: 'bash "${REPO_ROOT}/scripts/pub.sh"' }]), root), []);
});

// .github#189: a followed path that may not be the file that runs is not
// followed, so it gives no warning. Each "ok" twin shows the case still
// follows when the path is the one that runs.
test("a path that may not be the script that runs is not followed (#189)", () => {
  const root = scriptRoot({
    "npm.sh": "npm ci\n",
    // 1. A sibling through $(dirname "$0"), ${BASH_SOURCE%/*} or a variable
    // set from them, after a cd or pushd.
    "cd-dirname.sh": 'cd /tmp\nbash "$(dirname "$0")/npm.sh"\n',
    "cd-source.sh": 'pushd build\nsource "${BASH_SOURCE%/*}/npm.sh"\n',
    "cd-var.sh": 'D="$(dirname "$0")"\ncd "$1"\nbash "$D/npm.sh"\n',
    "cd-fn.sh": 'go() { cd "$1"; }\nbash "$(dirname "$0")/npm.sh"\n',
    "cd-redirect.sh": 'cd>/dev/null\nbash "$(dirname "$0")/npm.sh"\n',
    // A cd below the call can run first (a loop, a function called earlier).
    "before-cd.sh": 'bash "$(dirname "$0")/npm.sh"\ncd /tmp\n',
    "loop-cd.sh": 'for d in a b; do bash "$(dirname "$0")/npm.sh"; cd "$d"; done\n',
    "eval-cd.sh": 'eval "cd /tmp"\nbash "$(dirname "$0")/npm.sh"\n',
    "cd-abs.sh": 'D="$(cd "$(dirname "$0")" && pwd)"\ncd /tmp\nbash "$D/npm.sh"\n',
    "cd-then-abs.sh": 'cd build\nD="$(cd "$(dirname "$0")" && pwd)"\nbash "$D/npm.sh"\n',
    // 2. $0 forms in a script sourced from a step, or from a script that
    // changes directory.
    "zero.sh": 'bash "$(dirname "$0")/npm.sh"\n',
    "zero-var.sh": 'D="$(cd "$(dirname "$0")" && pwd)"\nbash "$D/npm.sh"\n',
    "bash-source.sh": 'bash "$(dirname "${BASH_SOURCE[0]}")/npm.sh"\n',
    "sources-zero.sh": 'source "$(dirname "${BASH_SOURCE[0]}")/zero.sh"\n',
    "cd-sources-zero.sh": 'D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"\ncd /tmp\nsource "$D/zero.sh"\n',
    "sources-sources-zero.sh": 'source "$(dirname "${BASH_SOURCE[0]}")/sources-zero.sh"\n',
    // 5. BASH_SOURCE and source under sh.
    "sh-source.sh": 'source "$(dirname "$0")/npm.sh"\n',
    "sh-dot.sh": '. "$(dirname "$0")/npm.sh"\n',
    "sh-shebang.sh": '#!/bin/sh\nbash "${BASH_SOURCE%/*}/npm.sh"\n',
    "bash-shebang.sh": '#!/usr/bin/env bash\nbash "${BASH_SOURCE%/*}/npm.sh"\n',
  });
  const run = (name, entry) => scriptNodeCommand(name, root, new Set(), entry);
  // 1
  for (const name of ["cd-dirname.sh", "cd-source.sh", "cd-var.sh", "cd-fn.sh", "cd-redirect.sh", "before-cd.sh", "loop-cd.sh", "eval-cd.sh", "cd-then-abs.sh"]) {
    assert.equal(run(name), null, name);
  }
  assert.equal(run("cd-abs.sh"), "npm (in scripts/npm.sh) (in scripts/cd-abs.sh)");
  // 2: entered with source or . from a step, $0 is the runner's script.
  const sourced = { shell: "bash", zeroOk: false };
  assert.equal(run("zero.sh", sourced), null);
  assert.equal(run("zero-var.sh", sourced), null);
  assert.equal(run("bash-source.sh", sourced), "npm (in scripts/npm.sh) (in scripts/bash-source.sh)");
  assert.equal(run("zero.sh"), "npm (in scripts/npm.sh) (in scripts/zero.sh)");
  // Sourced from a script run with bash, $0 is still that script's path.
  assert.equal(run("sources-zero.sh"), "npm (in scripts/npm.sh) (in scripts/zero.sh) (in scripts/sources-zero.sh)");
  assert.equal(
    run("sources-sources-zero.sh"),
    "npm (in scripts/npm.sh) (in scripts/zero.sh) (in scripts/sources-zero.sh) (in scripts/sources-sources-zero.sh)",
  );
  assert.equal(
    runNodeCommand("bash .github-workflows-src/scripts/sources-zero.sh", root),
    "npm (in scripts/npm.sh) (in scripts/zero.sh) (in scripts/sources-zero.sh)",
  );
  // ... but not after that script changes directory, nor from a step.
  assert.equal(run("cd-sources-zero.sh"), null);
  assert.equal(runNodeCommand("source .github-workflows-src/scripts/sources-zero.sh", root), null);
  assert.equal(runNodeCommand("source .github-workflows-src/scripts/zero.sh", root), null);
  assert.equal(runNodeCommand(". .github-workflows-src/scripts/bash-source.sh", root), "npm (in scripts/npm.sh) (in scripts/bash-source.sh)");
  assert.equal(runNodeCommand("bash .github-workflows-src/scripts/zero.sh", root), "npm (in scripts/npm.sh) (in scripts/zero.sh)");
  // The same script entered two ways: each way is read.
  assert.equal(
    runNodeCommand("source .github-workflows-src/scripts/zero.sh\nbash .github-workflows-src/scripts/zero.sh", root),
    "npm (in scripts/npm.sh) (in scripts/zero.sh)",
  );
  // 5: entered with sh, or a #!/bin/sh script run as ./PATH.
  const sh = { shell: "sh", zeroOk: true };
  assert.equal(run("bash-source.sh", sh), null);
  assert.equal(run("sh-source.sh", sh), null);
  assert.equal(run("sh-dot.sh", sh), "npm (in scripts/npm.sh) (in scripts/sh-dot.sh)");
  assert.equal(runNodeCommand("sh .github-workflows-src/scripts/bash-source.sh", root), null);
  assert.equal(runNodeCommand("./.github-workflows-src/scripts/sh-shebang.sh", root), null);
  assert.equal(
    runNodeCommand("./.github-workflows-src/scripts/bash-shebang.sh", root),
    "npm (in scripts/npm.sh) (in scripts/bash-shebang.sh)",
  );
  // A step under shell: sh cannot source.
  assert.equal(runNodeCommand("source .github-workflows-src/scripts/npm.sh", root, false, { shell: "sh" }), null);
  assert.equal(runNodeCommand(". .github-workflows-src/scripts/npm.sh", root, false, { shell: "sh" }), "npm (in scripts/npm.sh)");
  // 3. A relative checkout path after a cd, or under a working-directory
  // (step, job or workflow defaults.run). An absolute one still follows.
  assert.equal(runNodeCommand("cd app\nbash .github-workflows-src/scripts/npm.sh", root), null);
  assert.equal(runNodeCommand("cd app && ./.github-workflows-src/scripts/npm.sh", root), null);
  assert.equal(runNodeCommand('cd app\nbash "${GITHUB_WORKSPACE}/.github-workflows-src/scripts/npm.sh"', root), "npm (in scripts/npm.sh)");
  assert.equal(runNodeCommand('x="$(cd app && pwd)"\nbash .github-workflows-src/scripts/npm.sh', root), "npm (in scripts/npm.sh)");
  const step = { name: "S", run: "bash .github-workflows-src/scripts/npm.sh" };
  const hit = [{ job: "j", step: "S", command: "npm (in scripts/npm.sh)", warning: true }];
  assert.deepEqual(nodeBeforeSetup(wf([step]), root), hit);
  assert.deepEqual(nodeBeforeSetup(wf([{ ...step, "working-directory": "app" }]), root), []);
  for (const dir of [".", "./", "${{ github.workspace }}", "$GITHUB_WORKSPACE", "${GITHUB_WORKSPACE}/"]) {
    assert.deepEqual(nodeBeforeSetup(wf([{ ...step, "working-directory": dir }]), root), hit, dir);
  }
  const jobDefaults = wf([step]);
  jobDefaults.jobs.j.defaults = { run: { "working-directory": "app" } };
  assert.deepEqual(nodeBeforeSetup(jobDefaults, root), []);
  const wfDefaults = { ...wf([step]), defaults: { run: { "working-directory": "app" } } };
  assert.deepEqual(nodeBeforeSetup(wfDefaults, root), []);
  // 5. A step whose shell is not bash or sh: nothing is followed, not even
  // bash PATH, whose path that shell may expand (pwsh ${X}) or resolve (a
  // Set-Location) differently. A direct node command is still found.
  assert.deepEqual(nodeBeforeSetup(wf([{ ...step, shell: "pwsh" }]), root), []);
  for (const shell of ["pwsh", "cmd", "python {0}"]) {
    assert.equal(runNodeCommand("bash .github-workflows-src/scripts/npm.sh", root, false, { shell }), null, shell);
  }
  // No shell: on a Windows runner means pwsh.
  const windowsJob = wf([step]);
  windowsJob.jobs.j["runs-on"] = "windows-latest";
  assert.deepEqual(nodeBeforeSetup(windowsJob, root), []);
  windowsJob.jobs.j.steps = [{ ...step, shell: "bash" }];
  assert.deepEqual(nodeBeforeSetup(windowsJob, root), hit);
  const matrixJob = wf([step]);
  matrixJob.jobs.j["runs-on"] = "${{ matrix.os }}";
  matrixJob.jobs.j.strategy = { matrix: { os: ["ubuntu-latest"], include: [{ os: "windows-latest" }] } };
  assert.deepEqual(nodeBeforeSetup(matrixJob, root), []);
  matrixJob.jobs.j.strategy = { matrix: { os: ["ubuntu-latest", "ubuntu-24.04-arm"] } };
  assert.deepEqual(nodeBeforeSetup(matrixJob, root), hit);
  // A job container may have no bash (GitHub falls back to sh).
  const containerJob = wf([step]);
  containerJob.jobs.j.container = "node:20-alpine";
  assert.deepEqual(nodeBeforeSetup(containerJob, root), []);
  containerJob.jobs.j.steps = [{ ...step, shell: "bash" }];
  assert.deepEqual(nodeBeforeSetup(containerJob, root), hit);
  // ./PATH with no #! line runs under the calling shell.
  assert.equal(runNodeCommand("./.github-workflows-src/scripts/bash-source.sh", root, false, { shell: "sh" }), null);
  assert.equal(
    runNodeCommand("./.github-workflows-src/scripts/bash-source.sh", root),
    "npm (in scripts/npm.sh) (in scripts/bash-source.sh)",
  );
  const linuxJob = wf([step]);
  linuxJob.jobs.j["runs-on"] = ["self-hosted", "linux"];
  assert.deepEqual(nodeBeforeSetup(linuxJob, root), hit);
  assert.deepEqual(nodeBeforeSetup(wf([{ ...step, shell: "bash -e {0}" }]), root), hit);
  const jobShell = wf([step]);
  jobShell.jobs.j.defaults = { run: { shell: "python {0}" } };
  assert.deepEqual(nodeBeforeSetup(jobShell, root), []);
  assert.equal(runNodeCommand("npm ci", root, false, { shell: "pwsh" }), "npm");
  assert.equal(shellKind(undefined), "bash");
  assert.equal(shellKind("sh -e {0}"), "sh");
  assert.equal(shellKind("/usr/bin/bash --noprofile {0}"), "bash");
  assert.equal(shellKind("pwsh"), null);
  assert.equal(shellKind("bashful"), null);
  assert.equal(shellKind("/usr/bin/env bash {0}"), "bash");
  assert.equal(shellKind("/usr/bin/env sh -e {0}"), "sh");
  assert.equal(shellKind(undefined, true), null);
  assert.equal(shellKind("bash", true), "bash");
});

test(">| is a redirection, so its target is not read as a command (#189)", () => {
  assert.deepEqual(commandStarts("echo x >| npm.log"), ["echo x >| npm.log"]);
  assert.deepEqual(commandStarts("a >|node"), ["a >|node"]);
  assert.deepEqual(commandStarts("a | npm ci"), ["a | npm ci", "npm ci"]);
  const root = scriptRoot({ "clobber.sh": "printf ok >| node\n", "pipe.sh": "printf ok | node x\n" });
  assert.equal(scriptNodeCommand("clobber.sh", root), null);
  assert.equal(scriptNodeCommand("pipe.sh", root), "node (in scripts/pipe.sh)");
});

test("remote refs to this repo's actions are read as the local action", () => {
  const w = wf([{ name: "Config", uses: "singleton-sd/.github/actions/app-config-read@v1" }]);
  const acr = "node (in scripts/app-config-read-keys.sh) (in actions/app-config-read)";
  assert.deepEqual(nodeBeforeSetup(w, ROOT), [{ job: "j", step: "Config", command: acr, warning: true }]);
  assert.deepEqual(nodeBeforeSetup(wf([{ uses: SETUP }, { uses: "singleton-sd/.github/actions/app-config-read@v1" }]), ROOT), []);
  // npm-publish runs npm through scripts/npm-publish.sh.
  assert.deepEqual(nodeBeforeSetup(wf([{ name: "Pub", uses: "singleton-sd/.github/actions/npm-publish@v1.2.3" }]), ROOT), [
    { job: "j", step: "Pub", command: "npm (in scripts/npm-publish.sh) (in actions/npm-publish)", warning: true },
  ]);
  // A ref with a / and the owner in another case are read the same way.
  assert.equal(nodeBeforeSetup(wf([{ uses: "singleton-sd/.github/actions/app-config-read@release/v1" }]), ROOT).length, 1);
  assert.equal(nodeBeforeSetup(wf([{ uses: "Singleton-SD/.github/actions/app-config-read@v1" }]), ROOT).length, 1);
  // Only the owner and repo match in any case, not the path.
  assert.deepEqual(nodeBeforeSetup(wf([{ uses: "./ACTIONS/app-config-read" }]), ROOT), []);
  // A local ref to the same composite: node is only in the followed script
  // (bash --noprofile --norc of keys.sh), so a warning, not a failure.
  assert.deepEqual(nodeBeforeSetup(wf([{ name: "L", uses: "./.github-workflows-src/actions/app-config-read" }]), ROOT), [
    { job: "j", step: "L", command: acr, warning: true },
  ]);
  // Another owner's or repo's action is not this repo's.
  assert.deepEqual(nodeBeforeSetup(wf([{ uses: "other/.github/actions/app-config-read@v1" }]), ROOT), []);
  assert.deepEqual(nodeBeforeSetup(wf([{ uses: "singleton-sd/.github/actions/app-config-read" }]), ROOT), []);
  // A remote composite that sets Node up itself counts as a setup.
  const root = mkdtempSync(join(tmpdir(), "node-setup-remote-"));
  mkdirSync(join(root, "actions", "selfsetup"), { recursive: true });
  writeFileSync(join(root, "actions", "selfsetup", "action.yml"), `runs:\n  using: composite\n  steps:\n    - uses: ${SETUP}\n`);
  assert.deepEqual(nodeBeforeSetup(wf([{ uses: "singleton-sd/.github/actions/selfsetup@v1" }, { run: "node a" }]), root), []);
});

test("a direct hit in a composite is not hidden by a followed one, and a followed one never fails a later step", () => {
  const root = scriptRoot({ "x.sh": "npm ci\n" });
  const step = (run) => `    - shell: bash\n      run: ${run}\n`;
  const action = (name, body) => {
    mkdirSync(join(root, "actions", name), { recursive: true });
    writeFileSync(join(root, "actions", name, "action.yml"), `runs:\n  using: composite\n  steps:\n${body}`);
  };
  action("mixed", step('bash "${GITHUB_ACTION_PATH}/../../scripts/x.sh"') + step("npm ci") + `    - uses: ${SETUP}\n`);
  action("wrap", "    - uses: ./actions/mixed\n");
  assert.deepEqual(nodeBeforeSetup(wf([{ name: "M", uses: "./actions/mixed" }]), root), [
    { job: "j", step: "M", command: "npm (in actions/mixed)" },
  ]);
  assert.deepEqual(nodeBeforeSetup(wf([{ name: "W", uses: "./actions/wrap" }]), root), [
    { job: "j", step: "W", command: "npm (in actions/mixed) (in actions/wrap)" },
  ]);
  // A composite whose only hit is followed still counts as a setup.
  action("follows", step('bash "${GITHUB_ACTION_PATH}/../../scripts/x.sh"') + `    - uses: ${SETUP}\n`);
  assert.deepEqual(nodeBeforeSetup(wf([{ name: "F", uses: "./actions/follows" }, { run: "npm ci" }]), root), [
    { job: "j", step: "F", command: "npm (in scripts/x.sh) (in actions/follows)", warning: true },
  ]);
});

test("CLI warns, and passes, on a followed script or remote ref; fails on a direct one", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "node-setup-137-"));
  const file = join(dir, "w.yml");
  const job = (step) => `on:\n  workflow_call: {}\njobs:\n  j:\n    runs-on: x\n    steps:\n${step}`;
  const logged = [];
  t.mock.method(console, "log", (line) => logged.push(String(line)));
  writeFileSync(file, job("      - run: bash .github-workflows-src/scripts/npm-publish.sh\n"));
  assert.equal(main(["--root", ROOT, file]), 0);
  assert.match(logged.join("\n"), /::warning file=.*npm \(in scripts\/npm-publish\.sh\).*followed/);
  logged.length = 0;
  writeFileSync(file, job("      - uses: singleton-sd/.github/actions/app-config-read@v1\n"));
  assert.equal(main(["--root", ROOT, file]), 0);
  assert.match(logged.join("\n"), /::warning file=.*node \(in scripts\/app-config-read-keys\.sh\) \(in actions\/app-config-read\)/);
  logged.length = 0;
  writeFileSync(file, job(`      - uses: ${SETUP}\n      - run: bash .github-workflows-src/scripts/npm-publish.sh\n`));
  assert.equal(main(["--root", ROOT, file]), 0);
  assert.doesNotMatch(logged.join("\n"), /::warning/);
  // A Node command in the run step itself still fails, also next to a followed one.
  writeFileSync(file, job("      - run: |\n          bash .github-workflows-src/scripts/npm-publish.sh\n          npm ci\n"));
  assert.equal(main(["--root", ROOT, file]), 1);
  assert.match(logged.join("\n"), /FAIL .*runs npm before/);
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

// .github#311: anything main does not catch is one encoded ::error:: line, not
// Node's raw report. A missing --root puts raw text in readdirSync's message.
test("the CLI prints an uncaught error as one encoded ::error:: line", () => {
  const BAD = "x\r\n::stop-commands::y%";
  const script = fileURLToPath(new URL("./check-node-setup.mjs", import.meta.url));
  const r = spawnSync(process.execPath, [script, "--root", join(tmpdir(), `no-such-root-${BAD}`)], { encoding: "utf8" });
  assert.equal(r.status, 2);
  const log = r.stdout + r.stderr;
  assert.deepEqual(runnerCommands(log), ["error"], log);
  assert.match(r.stderr, /^::error::check-node-setup: ENOENT[^\r\n]*x%0D%0A::stop-commands::y%25/, log);
  assert.doesNotMatch(log, /\n\s+at /, "no stack");
  // An unknown option is printed printable.
  const opt = spawnSync(process.execPath, [script, `-${BAD}`], { encoding: "utf8" });
  assert.equal(opt.status, 2);
  assert.deepEqual(runnerCommands(opt.stdout + opt.stderr), [], opt.stderr);
});

// .github#417: an error reading a followed file names that file.
test("the CLI names a followed composite or script that cannot be read", () => {
  const script = fileURLToPath(new URL("./check-node-setup.mjs", import.meta.url));
  const cases = [
    ["actions/x/action.yml", (root) => {
      mkdirSync(join(root, "actions", "x"), { recursive: true });
      writeFileSync(join(root, "actions", "x", "action.yml"), "runs: [unclosed\n");
    }, "uses: ./actions/x"],
    ["scripts/d.sh", (root) => mkdirSync(join(root, "scripts", "d.sh"), { recursive: true }), "run: bash \"${RUNNER_TEMP}/github-workflows-src/scripts/d.sh\""],
  ];
  for (const [rel, make, step] of cases) {
    const root = mkdtempSync(join(tmpdir(), "node-setup-417-"));
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    make(root);
    writeFileSync(
      join(root, ".github", "workflows", "w.yml"),
      `on:\n  workflow_call: {}\njobs:\n  j:\n    runs-on: x\n    steps:\n      - ${step}\n`,
    );
    const r = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
    const log = r.stdout + r.stderr;
    assert.equal(r.status, 2, log);
    assert.deepEqual(runnerCommands(log), ["error"], log);
    assert.ok(r.stderr.startsWith(`::error::check-node-setup: ${rel}: `), log);
  }
});
