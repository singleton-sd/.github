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
import { isNodeSetup, isShared, main, nodeBeforeSetup, nodeCommand, stripComment } from "./check-node-setup.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SETUP = "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce";

// Left for .github#134 (pages-* files are out of this PR's scope). Entries
// may only be removed: a new violation fails the repository test.
const KNOWN = new Set([
  ".github/workflows/pages-build-app.yml config Read App Configuration",
  ".github/workflows/pages-deploy-app.yml plan Plan the deploy",
  ".github/workflows/pages-smoke.yml smoke Run live Pages smoke check",
]);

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

test("no shared workflow runs node before setup (except .github#134)", () => {
  const dir = join(ROOT, ".github", "workflows");
  const found = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".yml"))) {
    const rel = `.github/workflows/${name}`;
    const workflow = loadYaml(readFileSync(join(dir, name), "utf8"));
    if (!isShared(rel, workflow)) continue;
    for (const v of nodeBeforeSetup(workflow, ROOT)) found.push(`${rel} ${v.job} ${v.step}`);
  }
  assert.deepEqual(found.filter((f) => !KNOWN.has(f)), []);
});
