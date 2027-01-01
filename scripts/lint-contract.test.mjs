#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  LOCK_HEADER,
  buildLock,
  compositePinMismatchMessage,
  formatGeneratedNestedPinBlock,
  formatLock,
  lintRepo,
  parseLock,
  parseUsesLines,
  loadYaml,
  collectThirdPartyPins,
  LOAD_YAML_PY,
  USES_NODES_PY,
} from "./lint-contract.mjs";
import { runnerCommands } from "./workflow-command.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "lint-contract.mjs");
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "tests", "fixtures");
const PIN = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";
const PIN_LINE = `${PIN} # v7.0.1`;
const AZURE_SHA = "a641126d1b8aa4d1fa005f4f92df94a3a4c4c906";
const AZURE_PIN = `azure/login@${AZURE_SHA}`;
const AZURE_LINE = `${AZURE_PIN} # v3.1.0`;
const AZURE_WRONG_SHA = "0123456789abcdef0123456789abcdef01234567";

function tempRoot() {
  return mkdtempSync(join(tmpdir(), "lint-contract-"));
}

function write(root, rel, contents) {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

const SUMMARY = `
      - name: Write job summary
        env:
          WORKFLOW_REF: \${{ github.workflow_ref }}
          HEAD_SHA: \${{ github.sha }}
        run: |
          set -euo pipefail
          {
            echo "## Summary"
            echo "- workflow_ref: \\\`\$WORKFLOW_REF\\\`"
            echo "- sha: \\\`\$HEAD_SHA\\\`"
          } >> "\$GITHUB_STEP_SUMMARY"
`;

function reusableWorkflow({ extraInputs = "", extraSteps = "", secrets = "", name = "Pages build", filename = "pages-build.yml" } = {}) {
  return `# ${filename}
name: ${name}
on:
  workflow_call:
    inputs:
      working_directory:
        description: Site package directory relative to the repository root
        type: string
        default: "."
${extraInputs}    secrets:${secrets || " {}"}
permissions: {}
jobs:
  build:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - name: Check out repository
        uses: ${PIN_LINE}
      - name: Use working directory
        env:
          WORKING_DIRECTORY: \${{ inputs.working_directory }}
        run: echo "\$WORKING_DIRECTORY"
${extraSteps}${SUMMARY}`;
}

function selfTestYaml() {
  return `name: self-test
on:
  pull_request:
  push:
    branches: [main]
permissions: {}
jobs:
  pages-build:
    permissions:
      contents: read
    uses: ./.github/workflows/pages-build.yml
  pages-deploy:
    permissions:
      contents: read
    uses: ./.github/workflows/pages-deploy.yml
    with:
      dry_run: true
  pages-smoke:
    permissions:
      contents: read
    uses: ./.github/workflows/pages-smoke.yml
  self-test:
    name: self-test
    needs: [pages-build, pages-deploy, pages-smoke]
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - run: echo ok
`;
}

function deployWorkflow() {
  return reusableWorkflow({
    name: "Pages deploy",
    filename: "pages-deploy.yml",
    extraInputs: `      dry_run:
        description: Skip minting a token and deploying
        type: boolean
        default: false
`,
  }).replace("name: Pages build", "name: Pages deploy");
}

function smokeWorkflow() {
  return `name: Pages smoke
on:
  workflow_call:
    inputs:
      url:
        description: Live Pages URL
        type: string
        required: true
permissions: {}
jobs:
  smoke:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - name: Check out shared scripts
        uses: ${PIN_LINE}
        with:
          repository: \${{ job.workflow_repository }}
          persist-credentials: false
      - name: Fetch URL
        env:
          SMOKE_URL: \${{ inputs.url }}
        run: echo "\$SMOKE_URL"
${SUMMARY}`;
}

function passingTree(root) {
  write(root, ".github/workflows/pages-build.yml", reusableWorkflow());
  write(root, ".github/workflows/pages-deploy.yml", deployWorkflow());
  write(root, ".github/workflows/pages-smoke.yml", smokeWorkflow());
  write(root, ".github/workflows/self-test.yml", selfTestYaml());
  write(
    root,
    ".github/workflows/self-ci.yml",
    `name: self-ci
on:
  pull_request:
permissions: {}
jobs:
  self-ci:
    name: self-ci
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: ${PIN_LINE}
`,
  );
  write(
    root,
    ".github/workflows/self-release.yml",
    `name: self-release
on:
  workflow_run:
    workflows: [self-ci, self-test]
    types: [completed]
    branches: [main]
  workflow_dispatch:
concurrency:
  group: release-v1
  cancel-in-progress: false
permissions: {}
jobs:
  self-release:
    name: self-release
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: ${PIN_LINE}
`,
  );
  write(
    root,
    "actions/sample/action.yml",
    `name: Sample
description: Composite fixture
inputs:
  working_directory:
    description: unused
    required: false
    default: "."
runs:
  using: composite
  steps:
    - name: Write job summary
      shell: bash
      env:
        WORKFLOW_REF: \${{ github.workflow_ref }}
        HEAD_SHA: \${{ github.sha }}
      run: |
        set -euo pipefail
        echo "\$WORKFLOW_REF \$HEAD_SHA" >> "\$GITHUB_STEP_SUMMARY"
`,
  );
  const result = lintRepo(root, { writeLock: true });
  assert.equal(result.errors.join("\n"), "");
  return result;
}

test("parseUsesLines keeps local uses with zizmor comments", () => {
  const pins = parseUsesLines(
    "        uses: ./.github-workflows-src/actions/app-config-read # zizmor: ignore[self-repository]\n",
  );
  assert.equal(pins.length, 1);
  assert.equal(pins[0].uses, "./.github-workflows-src/actions/app-config-read");
});

test("parseUsesLines matches compact list-item uses", () => {
  const pins = parseUsesLines("      - uses: ./actions/sample\n");
  assert.equal(pins.length, 1);
  assert.equal(pins[0].uses, "./actions/sample");
});

test("parseUsesLines reads quoted keys and quoted values (.github#407)", () => {
  const sha = "a".repeat(40);
  const pins = parseUsesLines(
    [
      `      - "uses": actions/checkout@${sha} # v6.0.0`,
      `        'uses': actions/checkout@${sha} # v6.0.1`,
      `        uses: "actions/checkout@${sha}" # v6.0.2`,
      `      - "uses": 'actions/checkout@${sha}'`,
      `        uses: actions/checkout@v6`,
      `        uses: # a comment, no value`,
      `        notuses: actions/checkout@${sha} # v1`,
      `        "uses"x: actions/checkout@${sha} # v1`,
    ].join("\n"),
  );
  assert.deepEqual(pins, [
    { uses: `actions/checkout@${sha}`, version: "v6.0.0" },
    { uses: `actions/checkout@${sha}`, version: "v6.0.1" },
    { uses: `actions/checkout@${sha}`, version: "v6.0.2" },
    { uses: `actions/checkout@${sha}`, version: "" },
    { uses: "actions/checkout@v6", version: "" },
  ]);
});

test("passing tree is clean", () => {
  const root = tempRoot();
  const result = passingTree(root);
  assert.equal(result.errors.length, 0);
  assert.match(result.lock, /version: 'v0\.0\.3'/);
  assert.match(result.lock, /actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1/);
  assert.match(result.lock, /ref: 'v7\.0\.1'/);
});

test("secrets: inherit fails", () => {
  const root = tempRoot();
  passingTree(root);
  write(
    root,
    ".github/workflows/pages-build.yml",
    reusableWorkflow().replace("jobs:", "jobs:\n  leaked:\n    runs-on: ubuntu-latest\n    secrets: inherit\n    steps: []\n"),
  );
  const result = lintRepo(root);
  assert.ok(result.errors.some((error) => error.includes("secrets: inherit")));
});

test("unpinned uses fail", () => {
  const root = tempRoot();
  passingTree(root);
  write(
    root,
    ".github/workflows/pages-build.yml",
    reusableWorkflow().replace(PIN_LINE, "actions/checkout@v4"),
  );
  const result = lintRepo(root);
  assert.ok(result.errors.some((error) => error.includes("unpinned uses")));
});

test("a quoted uses: key is linted and locked like a bare one (.github#407)", () => {
  const root = tempRoot();
  passingTree(root);
  const quote = (text) => text.replace(/^([ \t]*(?:- )?)uses: /gm, '$1"uses": ');
  // Every pin quoted: each is still collected, so its lock entry isn't
  // called unused.
  const dir = join(root, ".github/workflows");
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".yml"))) {
    write(root, `.github/workflows/${name}`, quote(readFileSync(join(dir, name), "utf8")));
  }
  assert.match(readFileSync(join(dir, "pages-build.yml"), "utf8"), /"uses": /);
  assert.deepEqual(lintRepo(root).errors, []);
  // Tag-pinned and quoted: still refused.
  write(
    root,
    ".github/workflows/pages-build.yml",
    quote(reusableWorkflow().replace(PIN_LINE, "actions/checkout@v4")),
  );
  assert.ok(lintRepo(root).errors.some((error) => error.includes("unpinned uses: actions/checkout@v4")));
});

test("a uses: the line reader can't see fails loudly (.github#407)", () => {
  const tag = "docker/login-action@v3";
  // Each is valid YAML that actionlint accepts; none is a block uses: line.
  const shapes = {
    "space before colon": `      - uses : ${tag}\n`,
    "quoted key, space before colon": `      - "uses" : ${tag}\n`,
    "complex key": `      - ? uses\n        : ${tag}\n`,
    "!!str tag": `      - uses: !!str ${tag}\n`,
    "anchor": `      - uses: &pin ${tag}\n`,
    "value on the next line": `      - uses:\n          ${tag}\n`,
    "flow mapping": `      - {uses: ${tag}}\n`,
    "quoted flow mapping": `      - {"uses": "${tag}"}\n`,
    "escaped key": `      - "u\\x73es": ${tag}\n`,
    "folded block scalar": `      - uses: >-\n          ${tag}\n`,
  };
  for (const [name, steps] of Object.entries(shapes)) {
    const root = tempRoot();
    passingTree(root);
    write(root, ".github/workflows/probe.yml", probeWorkflow(steps));
    const errors = lintRepo(root).errors;
    assert.ok(
      errors.some((e) => e.startsWith(`.github/workflows/probe.yml: uses: ${tag} at line `) && e.includes("must be written as a block")),
      `${name}: ${errors.join("\n")}`,
    );
  }
  // Job-level and composite flow sequences too.
  const root = tempRoot();
  passingTree(root);
  write(root, ".github/workflows/probe.yml", `name: probe\non: push\npermissions: {}\njobs: {a: {uses: ./x.yml}}\n`);
  write(root, "actions/probe/action.yml", `name: probe\ndescription: x\nruns:\n  using: composite\n  steps: [{uses: ${tag}}]\n`);
  const errors = lintRepo(root).errors;
  assert.ok(errors.some((e) => e.startsWith(".github/workflows/probe.yml: uses: ./x.yml at line 4 must be written")), errors.join("\n"));
  assert.ok(errors.some((e) => e.startsWith(`actions/probe/action.yml: uses: ${tag} at line 5 must be written`)), errors.join("\n"));
});

const PROBE_SHA = "b".repeat(40);
function probeWorkflow(steps) {
  return `name: probe\non: push\npermissions: {}\njobs:\n  probe:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`;
}

test("job container: and services images must be pinned by digest (.github#414)", () => {
  const digest = `sha256:${"c".repeat(64)}`;
  const job = (extra) => `name: probe\non: push\npermissions: {}\njobs:\n  probe:\n    runs-on: ubuntu-latest\n${extra}    steps:\n      - run: "true"\n`;
  const msg = (where, image) => `.github/workflows/probe.yml: unpinned ${where}: ${JSON.stringify(image)} (pin images by @sha256:<digest>; an expression is not checked, so it is refused)`;
  const cases = [
    // [name, job keys, refused where, refused value]
    ["container tag", "    container: alpine:3\n", "jobs.probe.container", "alpine:3"],
    ["container docker:// tag", "    container: docker://alpine:3\n", "jobs.probe.container", "docker://alpine:3"],
    ["container.image tag", "    container:\n      image: node:24\n", "jobs.probe.container.image", "node:24"],
    ["container expression", "    container: ${{ inputs.image }}\n", "jobs.probe.container", "${{ inputs.image }}"],
    ["container expression before a digest", `    container: \${{matrix.reg}}/alpine@${digest}\n`, "jobs.probe.container", `\${{matrix.reg}}/alpine@${digest}`],
    ["service expression before a digest", `    services:\n      r:\n        image: redis:\${{matrix.v}}@${digest}\n`, "jobs.probe.services.r.image", `redis:\${{matrix.v}}@${digest}`],
    ["services expression", "    services: ${{ fromJSON(inputs.s) }}\n", "jobs.probe.services", "${{ fromJSON(inputs.s) }}"],
    ["container short digest", "    container: alpine@sha256:abc\n", "jobs.probe.container", "alpine@sha256:abc"],
    ["container upper-case digest", `    container: alpine@sha256:${"C".repeat(64)}\n`, "jobs.probe.container", `alpine@sha256:${"C".repeat(64)}`],
    ["container.image number", "    container:\n      image: 7\n", "jobs.probe.container.image", 7],
    ["service tag", "    services:\n      r:\n        image: redis:7\n", "jobs.probe.services.r.image", "redis:7"],
    ["service expression", "    services:\n      r:\n        image: ${{ matrix.img }}\n", "jobs.probe.services.r.image", "${{ matrix.img }}"],
    ["service string", "    services:\n      r: redis:7\n", "jobs.probe.services.r", "redis:7"],
    ["second service only", `    services:\n      a:\n        image: redis@${digest}\n      b:\n        image: postgres:17\n`, "jobs.probe.services.b.image", "postgres:17"],
    ["container digest", `    container: alpine@${digest}\n`],
    ["container tag and digest", `    container: alpine:3@${digest}\n`],
    ["container docker:// digest", `    container: docker://ghcr.io/o/i@${digest}\n`],
    ["container.image digest", `    container:\n      image: node@${digest}\n      options: --cpus 1\n`],
    ["service digest", `    services:\n      r:\n        image: redis@${digest}\n        ports: ["6379:6379"]\n`],
    ["registry port", `    services:\n      r:\n        image: host:5000/redis@${digest}\n`],
    ["null container", "    container:\n"],
  ];
  for (const [name, extra, where, value] of cases) {
    const root = tempRoot();
    passingTree(root);
    write(root, ".github/workflows/probe.yml", job(extra));
    const errors = lintRepo(root, { writeLock: true }).errors;
    if (where) {
      assert.deepEqual(errors.filter((e) => e.includes("unpinned jobs.")), [msg(where, value)], `${name}: ${errors.join("\n")}`);
    } else {
      assert.deepEqual(errors, [], name);
    }
  }
});

test("an unpinned job image turns off lock pruning (.github#414)", () => {
  const root = tempRoot();
  passingTree(root);
  // A pin only this file uses, locked while the file is clean.
  write(root, ".github/workflows/probe.yml", probeWorkflow(`      - uses: only/here@${PROBE_SHA} # v1.0.0\n`));
  assert.deepEqual(lintRepo(root, { writeLock: true }).errors, []);
  const locked = readFileSync(join(root, ".github/workflows/actions.lock"), "utf8");
  assert.match(locked, /only\/here@/);
  // The step is gone and the job has an unpinned container: the error stops
  // --write-lock from pruning the entry.
  write(root, ".github/workflows/probe.yml", probeWorkflow(`      - run: "true"\n`).replace("    runs-on: ubuntu-latest\n", "    runs-on: ubuntu-latest\n    container: alpine:3\n"));
  const result = lintRepo(root, { writeLock: true });
  assert.ok(result.errors.some((e) => e.includes("unpinned jobs.probe.container")), result.errors.join("\n"));
  assert.match(readFileSync(join(root, ".github/workflows/actions.lock"), "utf8"), /only\/here@/);
});

test("uses: text that isn't a job or step uses: is not a pin (.github#407)", () => {
  const root = tempRoot();
  passingTree(root);
  write(
    root,
    ".github/workflows/probe.yml",
    probeWorkflow(
      `      - run: |\n          cat <<'YAML'\n          uses: evil/x@v1\n          uses: evil/y@${PROBE_SHA} # v1.0.0\n          YAML\n` +
        `      - uses: ./actions/sample\n        with:\n          uses: some-input\n`,
    ).replace("    runs-on: ubuntu-latest\n", "    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        include:\n          - uses: node20\n"),
  );
  const result = lintRepo(root, { writeLock: true });
  assert.deepEqual(result.errors, []);
  assert.doesNotMatch(readFileSync(join(root, ".github/workflows/actions.lock"), "utf8"), /evil/);
});

test("a hidden uses: can't hide behind a decoy line of the same value (.github#407)", () => {
  const root = tempRoot();
  passingTree(root);
  const pin = `evil/x@${PROBE_SHA}`;
  write(root, ".github/workflows/probe.yml", probeWorkflow(`      - {uses: ${pin}}\n      - run: |\n          uses: ${pin} # v9.9.9\n`));
  const errors = lintRepo(root).errors;
  assert.ok(errors.some((e) => e.startsWith(`.github/workflows/probe.yml: uses: ${pin} at line 8 must be written`)), errors.join("\n"));
});

test("a step reused through an alias or merge key is one pin (.github#407)", () => {
  const root = tempRoot();
  passingTree(root);
  write(
    root,
    ".github/workflows/probe.yml",
    `name: probe\non: push\npermissions: {}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - &co\n        uses: ${PIN_LINE}\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - *co\n      - <<: *co\n        name: merged\n`,
  );
  assert.deepEqual(lintRepo(root).errors, []);
  // An anchored mapping that itself merges, merged again after PyYAML has
  // flattened it in place: valid YAML, not a repeated key.
  assert.deepEqual(loadYaml("base: &base {name: a, uses: x}\njobs: {a: {steps: [&s1 {<<: *base, name: x}]}, b: {<<: *s1}}\n").jobs.b, {
    name: "x",
    uses: "x",
  });
});

test("the uses: YAML keeps is the one checked (.github#407)", () => {
  const pinned = `actions/checkout@${"a".repeat(40)}`;
  const cases = {
    // A step's own key overrides the merged one.
    "merge override": `x: &b {name: b, uses: ${pinned}}\n` + probeWorkflow(`      - <<: *b\n        uses: evil/x@main\n`),
  };
  for (const [name, text] of Object.entries(cases)) {
    const root = tempRoot();
    passingTree(root);
    write(root, ".github/workflows/probe.yml", text);
    const errors = lintRepo(root).errors;
    assert.ok(errors.includes(".github/workflows/probe.yml: unpinned uses: evil/x@main"), `${name}: ${errors.join("\n")}`);
  }
});

test("pin lines are found by YAML's own line breaks (.github#407)", () => {
  const root = tempRoot();
  passingTree(root);
  const sha = "a".repeat(40);
  // Lone \r breaks: a split on \n alone would read the decoy line below.
  write(
    root,
    ".github/workflows/probe.yml",
    `on: push\r# x\r# y\nname: probe\npermissions: {}\njobs:\n  probe:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: a/b@${sha}\n        with:\n          uses: a/b@${sha} # v1.0.0\n`,
  );
  const errors = lintRepo(root).errors;
  assert.ok(errors.includes(`.github/workflows/probe.yml: uses: a/b@${sha} is missing a # vX.Y.Z comment`), errors.join("\n"));
});

test("a YAML parse error keeps its message on one line (.github#407)", () => {
  const root = tempRoot();
  passingTree(root);
  write(root, ".github/workflows/probe.yml", "jobs:\n  a: [\n");
  const error = lintRepo(root).errors.find((e) => e.startsWith(".github/workflows/probe.yml: YAML parse error: "));
  assert.ok(error);
  assert.doesNotMatch(error, /\n/);
  assert.match(error, /line \d+, column \d+/);
});

test("a repeated key in a workflow is an error, not a hidden value (.github#407)", () => {
  const pinned = `actions/checkout@${"a".repeat(40)}`;
  const cases = {
    "uses twice": probeWorkflow(`      - uses: docker/login-action@v3\n        uses: ${pinned} # v1.0.0\n`),
    "steps twice": probeWorkflow(`      - uses: docker/login-action@v3\n    steps:\n      - uses: ${pinned} # v1.0.0\n`),
    "jobs twice": `${probeWorkflow(`      - uses: docker/login-action@v3\n`)}jobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ${pinned} # v1.0.0\n`,
  };
  for (const [name, text] of Object.entries(cases)) {
    const root = tempRoot();
    passingTree(root);
    write(root, ".github/workflows/probe.yml", text);
    const errors = lintRepo(root).errors;
    assert.ok(
      errors.some((e) => e.startsWith(".github/workflows/probe.yml: YAML parse error: ") && e.includes("found duplicate key")),
      `${name}: ${errors.join("\n")}`,
    );
  }
});

test("a hidden uses: turns off lock pruning (.github#407)", () => {
  const root = tempRoot();
  const generated = passingTree(root);
  // Every pinned step as "uses :": nothing is collected, so without the
  // guard the lock would be pruned to nothing.
  const dir = join(root, ".github/workflows");
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".yml"))) {
    write(root, `.github/workflows/${name}`, readFileSync(join(dir, name), "utf8").replace(/^([ \t]*(?:- )?)uses: /gm, "$1uses : "));
  }
  const result = lintRepo(root, { writeLock: true });
  assert.ok(result.errors.some((e) => e.includes("must be written as a block")));
  // workflows: lists are rebuilt from what was collected; the entries stay.
  const before = parseLock(generated.lock).dependencies;
  const after = parseLock(readFileSync(join(root, ".github/workflows/actions.lock"), "utf8")).dependencies;
  assert.ok(Object.keys(before).length > 0);
  assert.deepEqual(after, before);
});

test("a file that doesn't parse turns off lock pruning (.github#407)", () => {
  const root = tempRoot();
  const generated = passingTree(root);
  // A pin only this file uses, locked while the file still parses.
  const only = probeWorkflow(`      - uses: only/here@${PROBE_SHA} # v1.0.0\n`);
  write(root, ".github/workflows/probe.yml", only);
  assert.deepEqual(lintRepo(root, { writeLock: true }).errors, []);
  const locked = readFileSync(join(root, ".github/workflows/actions.lock"), "utf8");
  assert.match(locked, /only\/here@/);
  assert.notEqual(locked, generated.lock);
  // A repeated key: loadYaml fails on it. The pin is now a flow mapping,
  // which the line fallback can't see either.
  write(
    root,
    ".github/workflows/probe.yml",
    probeWorkflow(`      - {uses: only/here@${PROBE_SHA}}\n`).replace("permissions: {}\n", "permissions: {}\nenv: {A: 1, A: 2}\n"),
  );
  const result = lintRepo(root, { writeLock: true });
  assert.ok(result.errors.some((e) => e.startsWith(".github/workflows/probe.yml: YAML parse error")), result.errors.join("\n"));
  assert.deepEqual(
    parseLock(readFileSync(join(root, ".github/workflows/actions.lock"), "utf8")).dependencies,
    parseLock(locked).dependencies,
  );
  // It has no generated block, so there is none to report as not checked.
  assert.ok(!result.errors.some((e) => e.includes("generated-nested-pins")), result.errors.join("\n"));
});

test("self-test caller check reads job uses:, not text in a run: script (.github#407)", () => {
  const root = tempRoot();
  passingTree(root);
  const path = join(root, ".github/workflows/self-test.yml");
  const raw = readFileSync(path, "utf8");
  assert.match(raw, /uses: \.\/\.github\/workflows\/pages-smoke\.yml/);
  write(
    root,
    ".github/workflows/self-test.yml",
    raw.replace("uses: ./.github/workflows/pages-smoke.yml", "uses: ./.github/workflows/pages-smoke-disabled.yml") +
      `  decoy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          uses: ./.github/workflows/pages-smoke.yml\n`,
  );
  const errors = lintRepo(root).errors;
  assert.ok(
    errors.includes(".github/workflows/pages-smoke.yml: self-test.yml must call this workflow via uses: ./.github/workflows/pages-smoke.yml"),
    errors.join("\n"),
  );
});


test("docker:// uses must be pinned by digest and stay out of the lock (.github#410)", () => {
  const digest = `sha256:${"c".repeat(64)}`;
  const cases = {
    tag: ["docker://alpine:3.20", true],
    bare: ["docker://alpine", true],
    "registry and tag": ["docker://ghcr.io/org/img:latest", true],
    "short digest": ["docker://alpine@sha256:abc", true],
    "tag and digest": [`docker://alpine:3.20@${digest}`, false],
    digest: [`docker://ghcr.io/org/img@${digest}`, false],
  };
  for (const [name, [uses, refused]] of Object.entries(cases)) {
    const root = tempRoot();
    passingTree(root);
    write(root, ".github/workflows/probe.yml", probeWorkflow(`      - uses: ${uses}\n`));
    const result = lintRepo(root, { writeLock: true });
    const message = `.github/workflows/probe.yml: unpinned uses: ${uses} (pin docker:// images by @sha256:<digest>)`;
    if (refused) {
      assert.ok(result.errors.includes(message), `${name}: ${result.errors.join("\n")}`);
    } else {
      assert.deepEqual(result.errors, [], name);
      assert.doesNotMatch(readFileSync(join(root, ".github/workflows/actions.lock"), "utf8"), /docker:/, name);
    }
  }
  // A Docker container action's runs.image too; a Dockerfile is built from
  // the repository, so it isn't an image reference.
  // The runner reads using: and the docker:// prefix in any case.
  const images = [
    ["docker", "docker://ghcr.io/org/img:latest", true],
    ["Docker", "docker://alpine:3", true],
    ["DOCKER", "docker://alpine:3", true],
    ["docker", "DOCKER://alpine:3", true],
    ["docker", "Docker://alpine:3", true],
    ["docker", `docker://ghcr.io/org/img@${digest}`, false],
    ["Docker", `DOCKER://ghcr.io/org/img@${digest}`, false],
    ["docker", `docker://img@sha256:${"C".repeat(64)}`, true],
    ["docker", "Dockerfile", false],
  ];
  for (const [using, image, refused] of images) {
    const root = tempRoot();
    passingTree(root);
    write(root, "actions/img/action.yml", `name: img\ndescription: x\nruns:\n  using: ${using}\n  image: ${image}\n`);
    const errors = lintRepo(root).errors;
    assert.equal(errors.includes(`actions/img/action.yml: unpinned runs.image: ${image} (pin docker:// images by @sha256:<digest>)`), refused, `${image}: ${errors.join("\n")}`);
    if (!refused) {
      assert.deepEqual(errors, [], image);
    }
  }
});

test("missing permissions: {} fails", () => {
  const root = tempRoot();
  passingTree(root);
  write(
    root,
    ".github/workflows/pages-build.yml",
    reusableWorkflow().replace("permissions: {}", "permissions:\n  contents: read"),
  );
  const result = lintRepo(root);
  assert.ok(result.errors.some((error) => error.includes("permissions: {}")));
});

test("github.workflow concurrency fails", () => {
  const root = tempRoot();
  passingTree(root);
  write(
    root,
    ".github/workflows/self-release.yml",
    `name: self-release
on:
  workflow_dispatch:
concurrency:
  group: \${{ github.workflow }}
permissions: {}
jobs:
  self-release:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: ${PIN_LINE}
`,
  );
  lintRepo(root, { writeLock: true });
  const result = lintRepo(root);
  assert.ok(result.errors.some((error) => error.includes("github.workflow")));
});

test("interpolated inputs in run fail", () => {
  const root = tempRoot();
  passingTree(root);
  write(
    root,
    ".github/workflows/pages-build.yml",
    reusableWorkflow({
      extraSteps: `      - name: Bad interpolation
        run: echo "\${{ inputs.working_directory }}"
`,
    }),
  );
  const result = lintRepo(root);
  assert.ok(result.errors.some((error) => error.includes("interpolate")));
});

test("missing working_directory on caller checkout fails", () => {
  const root = tempRoot();
  passingTree(root);
  write(
    root,
    ".github/workflows/pages-build.yml",
    reusableWorkflow().replace(
      `      working_directory:
        description: Site package directory relative to the repository root
        type: string
        default: "."
`,
      "",
    ),
  );
  const result = lintRepo(root);
  assert.ok(result.errors.some((error) => error.includes("working_directory")));
});

test("missing dry_run on deploy workflow fails", () => {
  const root = tempRoot();
  passingTree(root);
  write(
    root,
    ".github/workflows/pages-deploy.yml",
    reusableWorkflow({ name: "Pages deploy" }).replace("name: Pages build", "name: Pages deploy"),
  );
  const result = lintRepo(root);
  assert.ok(result.errors.some((error) => error.includes("dry_run")));
});

test("missing job summary fails", () => {
  const root = tempRoot();
  passingTree(root);
  write(
    root,
    ".github/workflows/pages-smoke.yml",
    smokeWorkflow().replace(SUMMARY, ""),
  );
  const result = lintRepo(root);
  assert.ok(result.errors.some((error) => error.includes("job summary")));
});

test("missing self-test caller fails", () => {
  const root = tempRoot();
  passingTree(root);
  write(
    root,
    ".github/workflows/self-test.yml",
    selfTestYaml().replace("    uses: ./.github/workflows/pages-build.yml\n", ""),
  );
  const result = lintRepo(root);
  assert.ok(result.errors.some((error) => error.includes("self-test.yml must call")));
});

test("lock mismatch fails", () => {
  const root = tempRoot();
  passingTree(root);
  write(root, ".github/workflows/actions.lock", `${formatLock([])}`);
  const result = lintRepo(root);
  assert.ok(result.errors.some((error) => error.includes("actions.lock")));
});

test("duplicate uses of the same pin in one workflow write one lock key", () => {
  const root = tempRoot();
  passingTree(root);
  write(
    root,
    ".github/workflows/pages-deploy.yml",
    deployWorkflow().replace(
      `        uses: ${PIN_LINE}\n`,
      `        uses: ${PIN_LINE}\n      - name: Again\n        uses: ${PIN_LINE}\n`,
    ),
  );
  const result = lintRepo(root, { writeLock: true });
  assert.equal(result.errors.length, 0, result.errors.join("\n"));
  const lock = parseLock(result.lock);
  const list = lock.workflows[".github/workflows/pages-deploy.yml"] || [];
  assert.equal(list.filter((key) => key === PIN).length, 1);
});

test("lockfile duplicate workflow pin fails", () => {
  const root = tempRoot();
  const generated = passingTree(root);
  write(
    root,
    ".github/workflows/actions.lock",
    generated.lock.replace(
      `- '${PIN}'\n`,
      `- '${PIN}'\n        - '${PIN}'\n`,
    ),
  );
  const result = lintRepo(root);
  assert.ok(result.errors.some((error) => error.includes("duplicate dependency key")));
});

test("self-release is not required to have working_directory or dry_run", () => {
  const root = tempRoot();
  passingTree(root);
  const result = lintRepo(root);
  assert.equal(result.errors.length, 0);
  assert.equal(
    result.errors.some((error) => error.includes("self-release.yml") && error.includes("working_directory")),
    false,
  );
});

test("same-repo action SHA pins lock as owner/repo@sha", () => {
  const root = tempRoot();
  passingTree(root);
  const sha = "0e40c2d9fb4139c8715aeae28de50a417e7b72df";
  writeCompositePin(
    root,
    `singleton-sd/.github/actions/azure-oidc-login@${sha} # v1.0.6`,
  );
  const result = lintRepo(root, { writeLock: true });
  assert.equal(result.errors.join("\n"), "");
  const lock = parseLock(result.lock);
  const key = `singleton-sd/.github@${sha}`;
  assert.ok(lock.dependencies[key], result.lock);
  assert.equal(lock.dependencies[key].ref, "v1.0.6");
  assert.equal(
    Object.keys(lock.dependencies).some((item) => item.includes("/actions/azure-oidc-login@")),
    false,
    result.lock,
  );
});

test("same-repo action pin that disagrees with owner/repo lock key fails", () => {
  const root = tempRoot();
  passingTree(root);
  const oldSha = "0e40c2d9fb4139c8715aeae28de50a417e7b72df";
  const newSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  writeCompositePin(
    root,
    `singleton-sd/.github/actions/azure-oidc-login@${oldSha} # v1.0.6`,
  );
  const generated = lintRepo(root, { writeLock: true });
  assert.equal(generated.errors.join("\n"), "");
  write(root, ".github/workflows/actions.lock", generated.lock);
  writeCompositePin(
    root,
    `singleton-sd/.github/actions/azure-oidc-login@${newSha} # v1.0.7`,
  );
  const result = lintRepo(root);
  assert.ok(
    result.errors.some((error) =>
      error.includes("actions/azure-oidc-login/action.yml") &&
      error.includes(newSha) &&
      error.includes(oldSha),
    ),
    result.errors.join("\n"),
  );
});

test("local ./ uses are allowed without a lock entry", () => {
  const root = tempRoot();
  passingTree(root);
  const result = lintRepo(root);
  assert.equal(result.errors.length, 0);
  const lock = parseLock(result.lock);
  assert.equal(
    Object.keys(lock.dependencies).some((key) => key.startsWith("./")),
    false,
  );
});

test("CLI --write-lock then verify exits 0", () => {
  const root = tempRoot();
  passingTree(root);
  const written = spawnSync(process.execPath, [script, "--write-lock", root], {
    encoding: "utf8",
  });
  assert.equal(written.status, 0, written.stderr);
  const verified = spawnSync(process.execPath, [script, root], { encoding: "utf8" });
  assert.equal(verified.status, 0, verified.stderr);
  assert.match(verified.stdout, /lint-contract: passed/);
});

function writeCompositePin(root, pinLine) {
  write(
    root,
    "actions/azure-oidc-login/action.yml",
    `name: Azure OIDC login
description: Composite fixture
inputs:
  client-id:
    description: unused
    required: true
runs:
  using: composite
  steps:
    - name: Log in to Azure with OIDC
      uses: ${pinLine}
    - name: Write job summary
      shell: bash
      env:
        WORKFLOW_REF: \${{ github.workflow_ref }}
        HEAD_SHA: \${{ github.sha }}
      run: |
        set -euo pipefail
        echo "\$WORKFLOW_REF \$HEAD_SHA" >> "\$GITHUB_STEP_SUMMARY"
`,
  );
}

test("#440: an action's job summary may be in a script it calls", () => {
  const line = '      run: bash --noprofile --norc "${GITHUB_ACTION_PATH}/../../scripts/summary.sh"\n';
  const lint = (script) => {
    const root = mkdtempSync(join(tmpdir(), "lint-contract-summary-"));
    writeCompositePin(root, AZURE_PIN);
    const action = join(root, "actions/azure-oidc-login/action.yml");
    const text = readFileSync(action, "utf8");
    writeFileSync(action, text.slice(0, text.indexOf("      run: |")) + line);
    write(root, "scripts/summary.sh", script);
    return lintRepo(root).errors.filter((error) => error.includes("job summary"));
  };
  assert.deepEqual(lint('echo "- workflow_ref: $WORKFLOW_REF, $HEAD_SHA" >> "$GITHUB_STEP_SUMMARY"\n'), []);
  assert.equal(lint("echo nothing\n").length, 1);
  const execLine = '      run: exec bash --noprofile --norc "${GITHUB_ACTION_PATH}/../../scripts/summary.sh"\n';
  const lintExec = (script) => {
    const root = mkdtempSync(join(tmpdir(), "lint-contract-summary-exec-"));
    writeCompositePin(root, AZURE_PIN);
    const action = join(root, "actions/azure-oidc-login/action.yml");
    const text = readFileSync(action, "utf8");
    writeFileSync(action, text.slice(0, text.indexOf("      run: |")) + execLine);
    write(root, "scripts/summary.sh", script);
    return lintRepo(root).errors.filter((error) => error.includes("job summary"));
  };
  assert.deepEqual(lintExec('echo "- workflow_ref: $WORKFLOW_REF, $HEAD_SHA" >> "$GITHUB_STEP_SUMMARY"\n'), []);
});

test("Dependabot-style drop of a composite-only pin passes", () => {
  const root = join(FIXTURES, "actions-lock-dependabot-drop");
  const result = lintRepo(root);
  assert.equal(result.errors.join("\n"), "");
  assert.ok(
    result.pins.some((pin) => pin.uses === AZURE_PIN),
    "fixture must include the composite-only azure/login pin",
  );
  const cli = spawnSync(process.execPath, [script, root], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr + cli.stdout);
});

test("composite pin that disagrees with the lock fails", () => {
  const root = join(FIXTURES, "actions-lock-composite-mismatch");
  const result = lintRepo(root);
  const expected = compositePinMismatchMessage(
    "actions/azure-oidc-login/action.yml",
    "azure/login",
    AZURE_SHA,
    AZURE_WRONG_SHA,
  );
  assert.ok(
    result.errors.includes(expected),
    result.errors.join("\n"),
  );
  const cli = spawnSync(process.execPath, [script, root], { encoding: "utf8" });
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr + cli.stdout, /azure\/login pin .* does not match/);
  assert.match(cli.stderr + cli.stdout, new RegExp(AZURE_SHA));
  assert.match(cli.stderr + cli.stdout, new RegExp(AZURE_WRONG_SHA));
});

test("matching composite pin stays in the lock on write", () => {
  const root = tempRoot();
  passingTree(root);
  writeCompositePin(root, AZURE_LINE);
  const result = lintRepo(root, { writeLock: true });
  assert.equal(result.errors.join("\n"), "");
  const lock = parseLock(result.lock);
  assert.ok(lock.dependencies[AZURE_PIN]);
  assert.equal(lock.dependencies[AZURE_PIN].ref, "v3.1.0");
});

function appConfigWorkflow() {
  return reusableWorkflow({
    name: "Pages build with App Configuration",
    filename: "pages-build-app-config.yml",
  })
    .replace("name: Pages build", "name: Pages build with App Configuration")
    .replace(
      "permissions:\n      contents: read",
      "permissions:\n      contents: read\n      id-token: write",
    );
}

function writePagesBuildAppConfigTree(root) {
  write(
    root,
    ".github/workflows/pages-build.yml",
    reusableWorkflow({
      extraSteps: `      - name: App Configuration uses pages-build-app-config.yml
        run: echo pages-build-app-config.yml
`,
    }),
  );
  write(root, ".github/workflows/pages-build-app-config.yml", appConfigWorkflow());
  write(
    root,
    ".github/workflows/self-test.yml",
    selfTestYaml().replace(
      "    uses: ./.github/workflows/pages-smoke.yml\n",
      "    uses: ./.github/workflows/pages-smoke.yml\n  pages-build-app-config:\n    permissions:\n      contents: read\n      id-token: write\n    uses: ./.github/workflows/pages-build-app-config.yml\n",
    ),
  );
}

test("pages-build.yml must not request id-token: write", () => {
  const root = tempRoot();
  passingTree(root);
  writePagesBuildAppConfigTree(root);
  write(
    root,
    ".github/workflows/pages-build.yml",
    reusableWorkflow({
      extraSteps: `      - name: App Configuration uses pages-build-app-config.yml
        run: echo pages-build-app-config.yml
`,
    }).replace(
      "permissions:\n      contents: read",
      "permissions:\n      contents: read\n      id-token: write",
    ),
  );
  lintRepo(root, { writeLock: true });
  const result = lintRepo(root);
  assert.ok(
    result.errors.some((error) => error.includes("pages-build.yml") && error.includes("id-token: write")),
    result.errors.join("\n"),
  );
});

test("pages-build.yml templates must not grant id-token: write", () => {
  const root = tempRoot();
  passingTree(root);
  writePagesBuildAppConfigTree(root);
  write(
    root,
    "workflow-templates/pages-production.yml",
    `name: Deploy production GitHub Pages
on:
  push:
jobs:
  build:
    uses: singleton-sd/.github/.github/workflows/pages-build.yml@v1
    permissions:
      contents: read
      id-token: write
`,
  );
  lintRepo(root, { writeLock: true });
  const result = lintRepo(root);
  assert.ok(
    result.errors.some((error) => error.includes("workflow-templates/pages-production.yml") && error.includes("id-token: write")),
    result.errors.join("\n"),
  );
});

test("workflows that call app-config-read do not require a self-pin of azure-oidc-login", () => {
  const root = tempRoot();
  passingTree(root);
  writePagesBuildAppConfigTree(root);
  write(
    root,
    ".github/workflows/self-test.yml",
    selfTestYaml().replace(
      "    uses: ./.github/workflows/pages-smoke.yml\n",
      "    uses: ./.github/workflows/pages-smoke.yml\n  app-config-read:\n    permissions:\n      contents: read\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ./actions/app-config-read\n",
    ),
  );
  lintRepo(root, { writeLock: true });
  const result = lintRepo(root);
  assert.equal(
    result.errors.some((error) => error.includes("azure-oidc-login")),
    false,
    result.errors.join("\n"),
  );
  assert.ok(
    result.errors.some((error) =>
      error.includes("self-test.yml") && error.includes("azure/login"),
    ),
    result.errors.join("\n"),
  );
});

test("workflows that call app-config-read must SHA-pin nested azure/login", () => {
  const root = tempRoot();
  passingTree(root);
  writePagesBuildAppConfigTree(root);
  const oidcSha = "0e40c2d9fb4139c8715aeae28de50a417e7b72df";
  write(
    root,
    ".github/workflows/pages-build-app-config.yml",
    appConfigWorkflow().replace(
      `        uses: ${PIN_LINE}\n`,
      `        uses: ${PIN_LINE}\n      - uses: ./actions/app-config-read\n      - uses: singleton-sd/.github/actions/azure-oidc-login@${oidcSha} # v1.0.6\n`,
    ),
  );
  lintRepo(root, { writeLock: true });
  const result = lintRepo(root);
  assert.ok(
    result.errors.some((error) =>
      error.includes("pages-build-app-config.yml") && error.includes("azure/login"),
    ),
    result.errors.join("\n"),
  );
});

test("commented-out azure/login step does not satisfy nested login pin", () => {
  const root = tempRoot();
  passingTree(root);
  writePagesBuildAppConfigTree(root);
  const oidcSha = "0e40c2d9fb4139c8715aeae28de50a417e7b72df";
  write(
    root,
    ".github/workflows/pages-build-app-config.yml",
    appConfigWorkflow().replace(
      `        uses: ${PIN_LINE}\n`,
      `        uses: ${PIN_LINE}\n      - uses: ./actions/app-config-read\n      - uses: singleton-sd/.github/actions/azure-oidc-login@${oidcSha} # v1.0.6\n      # - name: Lock nested Azure OIDC login pin\n      #   if: \${{ github.run_attempt == 0 }}\n      #   uses: ${AZURE_LINE}\n      #   with:\n      #     client-id: 00000000-0000-0000-0000-000000000000\n      #     tenant-id: 00000000-0000-0000-0000-000000000000\n      #     subscription-id: 00000000-0000-0000-0000-000000000000\n`,
    ),
  );
  lintRepo(root, { writeLock: true });
  const result = lintRepo(root);
  assert.ok(
    result.errors.some((error) =>
      error.includes("pages-build-app-config.yml") && error.includes("azure/login"),
    ),
    result.errors.join("\n"),
  );
});

test("pages-build-app-config.yml must request id-token: write", () => {
  const root = tempRoot();
  passingTree(root);
  writePagesBuildAppConfigTree(root);
  write(
    root,
    ".github/workflows/pages-build-app-config.yml",
    reusableWorkflow({
      name: "Pages build with App Configuration",
      filename: "pages-build-app-config.yml",
    }).replace("name: Pages build", "name: Pages build with App Configuration"),
  );
  lintRepo(root, { writeLock: true });
  const result = lintRepo(root);
  assert.ok(
    result.errors.some((error) => error.includes("pages-build-app-config.yml") && error.includes("id-token: write")),
    result.errors.join("\n"),
  );
});

test("stale generated nested-pin block fails", () => {
  const root = join(FIXTURES, "actions-lock-nested-pin-stale");
  const result = lintRepo(root);
  assert.ok(
    result.errors.some((error) =>
      error.includes("generated-nested-pins block is stale"),
    ),
    result.errors.join("\n"),
  );
  const cli = spawnSync(process.execPath, [script, root], { encoding: "utf8" });
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr + cli.stdout, /generated-nested-pins block is stale/);
});

test("write-lock refreshes a generated nested-pin block from the composite", () => {
  const root = tempRoot();
  passingTree(root);
  write(
    root,
    "actions/sample/action.yml",
    `name: Sample
description: Composite fixture
inputs:
  unused:
    description: unused
    required: false
    default: "."
runs:
  using: composite
  steps:
    - name: Log in to Azure with OIDC
      uses: ${AZURE_LINE}
    - name: Write job summary
      shell: bash
      env:
        WORKFLOW_REF: \${{ github.workflow_ref }}
        HEAD_SHA: \${{ github.sha }}
      run: |
        set -euo pipefail
        echo "\$WORKFLOW_REF \$HEAD_SHA" >> "\$GITHUB_STEP_SUMMARY"
`,
  );
  write(
    root,
    ".github/workflows/self-ci.yml",
    `name: self-ci
on:
  pull_request:
permissions: {}
jobs:
  self-ci:
    name: self-ci
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: ${PIN_LINE}
      - uses: ./actions/sample
      # BEGIN generated-nested-pins
      # END generated-nested-pins
`,
  );
  const written = lintRepo(root, { writeLock: true });
  assert.equal(written.errors.join("\n"), "");
  const raw = readFileSync(join(root, ".github/workflows/self-ci.yml"), "utf8");
  assert.match(raw, /uses: azure\/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906 # v3\.1\.0/);
  // The lock is built from the rewritten workflow, not the one read before.
  const lock = parseLock(readFileSync(join(root, ".github/workflows/actions.lock"), "utf8"));
  assert.ok(lock.workflows[".github/workflows/self-ci.yml"].includes("azure/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906"), JSON.stringify(lock.workflows));
  const verified = lintRepo(root);
  assert.equal(verified.errors.join("\n"), "");
  // A hand edit inside the block in a shape the lint refuses: the rewrite
  // replaces it, so no error about the old line is left (.github#407).
  const path = join(root, ".github/workflows/self-ci.yml");
  writeFileSync(path, readFileSync(path, "utf8").replace("uses: azure/login@", "uses : azure/login@"));
  assert.ok(lintRepo(root).errors.some((e) => e.includes("must be written as a block")));
  assert.equal(lintRepo(root, { writeLock: true }).errors.join("\n"), "");
  // The same for a hand edit that breaks the YAML: no stale parse error.
  writeFileSync(path, readFileSync(path, "utf8").replace("uses: azure/login@", "uses: [azure/login@"));
  assert.ok(lintRepo(root).errors.some((e) => e.includes("YAML parse error")));
  assert.equal(lintRepo(root, { writeLock: true }).errors.join("\n"), "");
  // ...and the repaired file is still linted: its other errors surface.
  writeFileSync(
    path,
    readFileSync(path, "utf8")
      .replace("uses: azure/login@", "uses: [azure/login@")
      .replace("permissions: {}\n", "permissions: {}\nconcurrency:\n  group: ${{ github.workflow }}\n"),
  );
  const repaired = lintRepo(root, { writeLock: true }).errors;
  assert.deepEqual(repaired, [".github/workflows/self-ci.yml: concurrency groups must not use github.workflow"]);
});

// A composite with one real nested pin, called from a workflow with a
// generated block (.github#409).
function nestedPinTree(root, compositeSteps) {
  passingTree(root);
  write(
    root,
    "actions/sample/action.yml",
    `name: Sample\ndescription: Composite fixture\nruns:\n  using: composite\n  steps:\n    - uses: ${AZURE_LINE}\n${compositeSteps}    - name: Write job summary\n      shell: bash\n      env:\n        WORKFLOW_REF: \${{ github.workflow_ref }}\n        HEAD_SHA: \${{ github.sha }}\n      run: echo "\$WORKFLOW_REF \$HEAD_SHA" >> "\$GITHUB_STEP_SUMMARY"\n`,
  );
  write(
    root,
    ".github/workflows/self-ci.yml",
    `name: self-ci\non:\n  pull_request:\npermissions: {}\njobs:\n  self-ci:\n    name: self-ci\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n    steps:\n      - uses: ${PIN_LINE}\n      - run: |\n          uses: ./actions/other\n      - uses: ./actions/sample\n      # BEGIN generated-nested-pins\n      # END generated-nested-pins\n`,
  );
  write(root, "actions/other/action.yml", `name: Other\ndescription: x\nruns:\n  using: composite\n  steps:\n    - uses: other/x@${PROBE_SHA} # v1.0.0\n    - shell: bash\n      run: echo "\${{ github.workflow_ref }} \${{ github.sha }}" >> "\$GITHUB_STEP_SUMMARY"\n`);
}

test("uses: text in a run: script makes no nested pin (.github#409)", () => {
  const root = tempRoot();
  nestedPinTree(root, `    - shell: bash\n      run: |\n        uses: evil/x@${PROBE_SHA} # v1.0.0\n`);
  const written = lintRepo(root, { writeLock: true });
  assert.ok(!written.errors.some((e) => e.includes("self-ci.yml")), written.errors.join("\n"));
  const raw = readFileSync(join(root, ".github/workflows/self-ci.yml"), "utf8");
  assert.match(raw, /uses: azure\/login@/);
  // Neither the composite's run: line nor the workflow's run: line naming
  // ./actions/other is read as a step.
  assert.doesNotMatch(raw, /evil\/x|other\/x/);
  assert.doesNotMatch(readFileSync(join(root, ".github/workflows/actions.lock"), "utf8"), /evil\/x/);
});

test("a composite whose uses: can't all be read leaves the generated block alone (.github#409)", () => {
  const breaks = {
    "parse error": (text) => `${text}  broken: [\n`,
    // A valid mapping of steps, so the file parses.
    "steps mapping": (text) => text.replace(/ {2}steps:\n[\s\S]*$/, `  steps:\n    login:\n      uses: ${AZURE_LINE}\n`),
    "uses : line": (text) => text.replace(`    - uses: ${AZURE_LINE}`, `    - uses : ${AZURE_LINE}`),
    // The whole action as a list item: no runs: at the top.
    "document list": (text) => `- ${text.replace(/\n(?=.)/g, "\n  ")}`,
  };
  for (const [name, edit] of Object.entries(breaks)) {
    const root = tempRoot();
    nestedPinTree(root, "");
    assert.equal(lintRepo(root, { writeLock: true }).errors.join("\n"), "", name);
    const path = join(root, ".github/workflows/self-ci.yml");
    const before = readFileSync(path, "utf8");
    assert.match(before, /uses: azure\/login@/, name);
    const action = join(root, "actions/sample/action.yml");
    const edited = edit(readFileSync(action, "utf8"));
    assert.notEqual(edited, readFileSync(action, "utf8"), name);
    writeFileSync(action, edited);
    const errors = lintRepo(root, { writeLock: true }).errors;
    assert.ok(
      errors.includes(".github/workflows/self-ci.yml: generated-nested-pins block not checked: actions/sample/action.yml can't be read (see its own errors)"),
      `${name}: ${errors.join("\n")}`,
    );
    assert.equal(readFileSync(path, "utf8"), before, name);
  }
});

test("an azure/login line in a run: script doesn't satisfy the nested login pin (.github#409)", () => {
  const root = tempRoot();
  passingTree(root);
  writePagesBuildAppConfigTree(root);
  const oidcSha = "0e40c2d9fb4139c8715aeae28de50a417e7b72df";
  write(
    root,
    ".github/workflows/pages-build-app-config.yml",
    appConfigWorkflow().replace(
      `        uses: ${PIN_LINE}\n`,
      `        uses: ${PIN_LINE}\n      - uses: ./actions/app-config-read\n      - uses: singleton-sd/.github/actions/azure-oidc-login@${oidcSha} # v1.0.6\n      - run: |\n          uses: ${AZURE_LINE}\n`,
    ),
  );
  lintRepo(root, { writeLock: true });
  const errors = lintRepo(root).errors;
  assert.ok(errors.some((e) => e.includes("pages-build-app-config.yml") && e.includes("must SHA-pin nested azure/login")), errors.join("\n"));
});

test("YAML 1.1 booleans and = are strings, as GitHub reads them (.github#411)", () => {
  // ON/YES were one True to PyYAML: a repeated key, or, compared as
  // written, a job silently dropped. GitHub (YAML 1.2) reads two strings.
  assert.deepEqual(loadYaml("jobs:\n  on: {a: 1}\n  yes: {b: 2}\n  ON: {c: 3}\n"), { jobs: { on: { a: 1 }, yes: { b: 2 }, ON: { c: 3 } } });
  assert.deepEqual(loadYaml("a: yes\nb: true\nc: False\n"), { a: "yes", b: true, c: false });
  const root = tempRoot();
  passingTree(root);
  write(root, ".github/workflows/probe.yml", probeWorkflow(`      - uses: ${PIN_LINE}\n        env:\n          ON: a\n          YES: b\n          OFF: c\n          NO: d\n`));
  assert.deepEqual(lintRepo(root).errors, []);
  // A bare = key is a string, not a parse error.
  assert.deepEqual(loadYaml("x: {=: 1}\n"), { x: { "=": 1 } });
  // Keys the data would fold into one are still refused, in any spelling.
  assert.throws(() => loadYaml('x: {a: 1, "a": 2}\n'), /found duplicate key 'a'/);
  assert.throws(() => loadYaml("x: {true: 1, True: 2}\n"), /found duplicate key/);
  // ...including keys that only fold once passed on as JSON.
  assert.throws(() => loadYaml('jobs:\n  1: {permissions: write-all}\n  "1": {permissions: {}}\n'), /found duplicate key '1'/);
  assert.throws(() => loadYaml('x: {null: 1, "null": 2}\n'), /found duplicate key 'null'/);
  // ...and keys Python folds into one: 1 == 1.0 == true.
  assert.throws(() => loadYaml("a:\n  1: x\n  1.0: y\n"), /found duplicate key 1\.0/);
  assert.throws(() => loadYaml("a:\n  true: x\n  1: y\n"), /found duplicate key 1/);
  // A date is a string, as GitHub reads it, not a value JSON can't hold.
  assert.deepEqual(loadYaml("env: {SINCE: 2024-01-01}\n"), { env: { SINCE: "2024-01-01" } });
});

test("generated-block markers count only as comment lines of their own (.github#409)", () => {
  const root = tempRoot();
  nestedPinTree(root, "");
  const path = join(root, ".github/workflows/self-ci.yml");
  writeFileSync(path, readFileSync(path, "utf8").replace("      - uses: ./actions/sample\n", '      - run: grep "# BEGIN generated-nested-pins" self-ci.yml || true\n      - uses: ./actions/sample\n'));
  assert.equal(lintRepo(root, { writeLock: true }).errors.join("\n"), "");
  assert.match(readFileSync(path, "utf8"), /run: grep[^\n]*\n {6}- uses: \.\/actions\/sample\n {6}# BEGIN generated-nested-pins\n[\s\S]*uses: azure\/login@/);
});

test("generated-block markers inside a run: | script don't count (.github#409)", () => {
  const decoy = "      - name: Decoy\n        run: |\n          # BEGIN generated-nested-pins\n          echo keep-me\n          # END generated-nested-pins\n";
  // A decoy before the real block: the real block is the one written.
  const root = tempRoot();
  nestedPinTree(root, "");
  const path = join(root, ".github/workflows/self-ci.yml");
  writeFileSync(path, readFileSync(path, "utf8").replace("      - uses: ./actions/sample\n", `${decoy}      - uses: ./actions/sample\n`));
  assert.equal(lintRepo(root, { writeLock: true }).errors.join("\n"), "");
  const written = readFileSync(path, "utf8");
  assert.ok(written.includes(decoy), written);
  assert.match(written, /- uses: \.\/actions\/sample\n {6}# BEGIN generated-nested-pins\n[^\n]*\n[\s\S]*uses: azure\/login@/);
  // A decoy and no real block: the block is missing, and the script is
  // left as it is.
  const only = tempRoot();
  nestedPinTree(only, "");
  const onlyPath = join(only, ".github/workflows/self-ci.yml");
  const noBlock = readFileSync(onlyPath, "utf8")
    .replace("      # BEGIN generated-nested-pins\n      # END generated-nested-pins\n", "")
    .replace("      - uses: ./actions/sample\n", `${decoy}      - uses: ./actions/sample\n`);
  writeFileSync(onlyPath, noBlock);
  const errors = lintRepo(only, { writeLock: true }).errors;
  assert.ok(errors.some((e) => e.startsWith(".github/workflows/self-ci.yml: missing # BEGIN generated-nested-pins block")), errors.join("\n"));
  assert.equal(readFileSync(onlyPath, "utf8"), noBlock);
  // A file that doesn't parse is read by text: two markers are malformed,
  // not a guess.
  const broken = tempRoot();
  nestedPinTree(broken, "");
  const brokenPath = join(broken, ".github/workflows/self-ci.yml");
  const twice = `${readFileSync(brokenPath, "utf8").replace("      - uses: ./actions/sample\n", `${decoy}      - uses: ./actions/sample\n`)}  broken: [\n`;
  writeFileSync(brokenPath, twice);
  const brokenErrors = lintRepo(broken, { writeLock: true }).errors;
  assert.ok(brokenErrors.includes(".github/workflows/self-ci.yml: malformed generated-nested-pins block"), brokenErrors.join("\n"));
  assert.equal(readFileSync(brokenPath, "utf8"), twice);
});

test("two merge keys in one mapping are a repeated key (.github#411)", () => {
  const root = tempRoot();
  passingTree(root);
  const pinned = `actions/checkout@${"a".repeat(40)}`;
  write(
    root,
    ".github/workflows/probe.yml",
    `x: &a {uses: evil/x@main}\ny: &b {uses: ${pinned}}\n` + probeWorkflow(`      - <<: *a\n        <<: *b\n        name: two merges\n`),
  );
  const errors = lintRepo(root).errors;
  assert.ok(errors.some((e) => e.startsWith(".github/workflows/probe.yml: YAML parse error: ") && e.includes("found duplicate key '<<'")), errors.join("\n"));
});

test("jobs, a job, runs or steps of the wrong kind is an error and stops pruning (.github#411)", () => {
  const only = `only/pin@${PROBE_SHA}`;
  const cases = {
    "jobs list": [`name: probe\non: push\npermissions: {}\njobs:\n  - steps:\n      - uses: ${only} # v1.0.0\n`, "jobs at line 5 must be a mapping"],
    "job list": [`name: probe\non: push\npermissions: {}\njobs:\n  probe:\n    - uses: ${only} # v1.0.0\n`, "jobs.probe at line 6 must be a mapping"],
    "steps mapping": [`name: probe\non: push\npermissions: {}\njobs:\n  probe:\n    runs-on: ubuntu-latest\n    steps:\n      a:\n        uses: ${only} # v1.0.0\n`, "jobs.probe.steps at line 8 must be a list"],
  };
  for (const [name, [text, message]] of Object.entries(cases)) {
    const root = tempRoot();
    passingTree(root);
    write(root, ".github/workflows/probe.yml", probeWorkflow(`      - uses: ${only} # v1.0.0\n`));
    assert.deepEqual(lintRepo(root, { writeLock: true }).errors, [], name);
    write(root, ".github/workflows/probe.yml", text);
    const result = lintRepo(root, { writeLock: true });
    assert.ok(result.errors.includes(`.github/workflows/probe.yml: ${message}; uses: under it is not read (.github#411)`), `${name}: ${result.errors.join("\n")}`);
    assert.match(readFileSync(join(root, ".github/workflows/actions.lock"), "utf8"), /only\/pin/, name);
  }
  // runs.steps in an action, and runs itself.
  for (const [body, message] of [
    ["runs:\n  using: composite\n  steps:\n    a: {uses: x/y@main}\n", "runs.steps at line 6 must be a list"],
    ["runs:\n  - uses: x/y@main\n", "runs at line 4 must be a mapping"],
  ]) {
    const root = tempRoot();
    passingTree(root);
    write(root, "actions/probe/action.yml", `name: probe\ndescription: x\n${body}`);
    const errors = lintRepo(root).errors;
    assert.ok(errors.includes(`actions/probe/action.yml: ${message}; uses: under it is not read (.github#411)`), errors.join("\n"));
  }
  // An empty steps: or jobs: is not a wrong kind.
  assert.deepEqual(JSON.parse(spawnSync("python3", ["-I", "-c", USES_NODES_PY], { input: "jobs:\n  a:\n    steps:\n", encoding: "utf8" }).stdout).shape, []);
});

test("the YAML helpers read stdin as UTF-8 under any locale (.github#411)", () => {
  // LC_ALL=C with UTF-8 mode off: stdin would decode as ASCII.
  const env = { ...process.env, LC_ALL: "C" };
  const text = "# caf\u00e9 \u2028\njobs:\n  a:\n    uses: o/r/.github/workflows/x.yml@main\n";
  const load = spawnSync("python3", ["-I", "-X", "utf8=0", "-c", LOAD_YAML_PY], { input: text, encoding: "utf8", env });
  assert.equal(load.status, 0, load.stderr);
  assert.deepEqual(JSON.parse(load.stdout).jobs.a, { uses: "o/r/.github/workflows/x.yml@main" });
  const nodes = spawnSync("python3", ["-I", "-X", "utf8=0", "-c", USES_NODES_PY], { input: text, encoding: "utf8", env });
  assert.equal(nodes.status, 0, nodes.stderr);
  // U+2028 is a YAML line break, so the uses: is on line 5 (index 4).
  assert.deepEqual(JSON.parse(nodes.stdout).uses, [{ line: 4, value: "o/r/.github/workflows/x.yml@main" }]);
});

test("using: composite is matched in any case (.github#411)", () => {
  const root = tempRoot();
  passingTree(root);
  write(root, "actions/probe/action.yml", "name: probe\ndescription: x\ninputs:\n  a:\n    required: true\nruns:\n  using: Composite\n  steps: []\n");
  const errors = lintRepo(root).errors;
  assert.ok(errors.includes("actions/probe/action.yml: input 'a' must have a description"), errors.join("\n"));
});

test("a self-test.yml that doesn't parse skips the caller check (.github#407)", () => {
  const root = tempRoot();
  passingTree(root);
  const path = join(root, ".github/workflows/self-test.yml");
  writeFileSync(path, `${readFileSync(path, "utf8")}  broken: [\n`);
  const errors = lintRepo(root).errors;
  assert.ok(errors.some((e) => e.startsWith(".github/workflows/self-test.yml: YAML parse error")), errors.join("\n"));
  assert.ok(!errors.some((e) => e.includes("must call this workflow")), errors.join("\n"));
});

test("collectThirdPartyPins: a file that stopped parsing since it was read is an error (.github#407)", () => {
  const root = tempRoot();
  passingTree(root);
  const rel = ".github/workflows/self-ci.yml";
  const before = readFileSync(join(root, rel), "utf8");
  write(root, rel, `${before}  broken: [\n`);
  const collected = collectThirdPartyPins(root, new Map([[rel, { raw: before, pins: [], errors: [] }]]));
  assert.ok(collected.errors.some((e) => e.startsWith(`${rel}: YAML parse error: `)), collected.errors.join("\n"));
});

test("write-lock preserves generated-pin indentation from the marker line", () => {
  const root = tempRoot();
  passingTree(root);
  write(
    root,
    "actions/sample/action.yml",
    `name: Sample
description: Composite fixture
inputs:
  unused:
    description: unused
    required: false
    default: "."
runs:
  using: composite
  steps:
    - name: Log in to Azure with OIDC
      uses: ${AZURE_LINE}
    - name: Write job summary
      shell: bash
      env:
        WORKFLOW_REF: \${{ github.workflow_ref }}
        HEAD_SHA: \${{ github.sha }}
      run: |
        set -euo pipefail
        echo "\$WORKFLOW_REF \$HEAD_SHA" >> "\$GITHUB_STEP_SUMMARY"
`,
  );
  write(
    root,
    ".github/workflows/self-ci.yml",
    `name: self-ci
on:
  pull_request:
permissions: {}
jobs:
  self-ci:
    name: self-ci
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
        - uses: ${PIN_LINE}
        - uses: ./actions/sample
        # BEGIN generated-nested-pins
        # END generated-nested-pins
`,
  );
  const written = lintRepo(root, { writeLock: true });
  assert.equal(written.errors.join("\n"), "");
  const raw = readFileSync(join(root, ".github/workflows/self-ci.yml"), "utf8");
  assert.match(raw, /^        - name: Lock nested pin azure\/login$/m);
  assert.match(raw, /^          uses: azure\/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906 # v3\.1\.0$/m);
  const verified = lintRepo(root);
  assert.equal(verified.errors.join("\n"), "");
});

test("generated pnpm/action-setup nested pin sets TMPDIR (.github#474)", () => {
  const block = formatGeneratedNestedPinBlock([
    { uses: "pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115", version: "v6.1.1" },
  ]);
  assert.ok(block.includes("TMPDIR: ${{ runner.temp }}/pnpm-setup-tmp"), block);
});

test("missing workflow pin still fails after composite-only tolerance", () => {
  const root = tempRoot();
  passingTree(root);
  writeCompositePin(root, AZURE_LINE);
  lintRepo(root, { writeLock: true });
  write(
    root,
    ".github/workflows/actions.lock",
    `${LOCK_HEADER}
version: 'v0.0.3'
workflows: {}
dependencies: {}
`,
  );
  const result = lintRepo(root);
  assert.ok(result.errors.some((error) => error.includes("actions.lock") && error.includes("missing")));
  assert.equal(
    result.errors.some((error) => error.includes("azure/login") && error.includes("missing")),
    false,
    result.errors.join("\n"),
  );
});

// .github#261: a thrown error is one encoded ::error:: line. runnerCommands
// (workflow-command.mjs) reads the log as the runner does.

test("a thrown error prints one encoded ::error:: line, not a raw report", () => {
  const root = join(mkdtempSync(join(tmpdir(), "lint-contract-")), "x\r\n::stop-commands::y%");
  mkdirSync(join(root, ".github"), { recursive: true });
  writeFileSync(join(root, ".github/workflows"), ""); // a file, so reading the folder throws
  const cli = spawnSync(process.execPath, [script, root], { encoding: "utf8" });
  assert.equal(cli.status, 1);
  const log = cli.stdout + cli.stderr;
  assert.deepEqual(runnerCommands(log), ["error"], log);
  assert.match(log, /^::error::.*x%0D%0A::stop-commands::y%25/m);
});

// .github#400: --write-lock prunes entries no pin reaches and carries
// owner_id/repo_id to a new SHA of the same repository, as gh actions-lock
// does, so a bump needs no hand edit.
const OLD_LOGIN = "azure/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906";
const NEW_LOGIN = "azure/login@dd104cccd42cbd608de2c6d3d0c5822097a29b4e";
const ZIZMOR = "zizmorcore/zizmor-action@1b4550e929643b8b26a62303c6bd64814271a4f1";
const CODEQL = "github/codeql-action@33d7b85da1a04171e211befe2c739303b9a4c066";
const WF = ".github/workflows/ci.yml";
const lockEntry = (key, ref, extra = "") =>
  `    '${key}':\n        ref: '${ref}'\n        commit: 'sha1-${key.split("@")[1]}'\n${extra}`;
const ids = (owner, repo) => `        owner_id: ${owner}\n        repo_id: ${repo}\n`;
const lockText = (...entries) => `${LOCK_HEADER}\nversion: 'v0.0.3'\nworkflows:\n    '${WF}':\n        []\ndependencies:\n${entries.join("")}`;

test("write-lock: a bumped pin drops the old entry and keeps its owner_id/repo_id", () => {
  const existing = lockText(lockEntry(OLD_LOGIN, "v3.1.0", ids(6844498, 210798615)));
  const built = buildLock([{ uses: NEW_LOGIN, version: "v3.1.1", from: WF }], existing);
  assert.deepEqual(built.dropped, [OLD_LOGIN]);
  assert.deepEqual(built.nestedUnknown, []);
  const deps = parseLock(built.text).dependencies;
  assert.deepEqual(Object.keys(deps), [NEW_LOGIN]);
  assert.equal(deps[NEW_LOGIN].owner_id, 6844498);
  assert.equal(deps[NEW_LOGIN].repo_id, 210798615);
  assert.equal(deps[NEW_LOGIN].ref, "v3.1.1");
  // Writing again changes nothing.
  assert.equal(buildLock([{ uses: NEW_LOGIN, version: "v3.1.1", from: WF }], built.text).text, built.text);
});

test("write-lock: nested actions listed in a kept entry's uses: stay", () => {
  const existing = lockText(
    lockEntry(CODEQL, "v4.31.9", ids(5, 6)),
    lockEntry(ZIZMOR, "v0.9.2", `${ids(7, 8)}        uses:\n            - '${CODEQL}'\n`),
  );
  const built = buildLock([{ uses: ZIZMOR, version: "v0.9.2", from: WF }], existing);
  assert.deepEqual(built.dropped, []);
  assert.deepEqual(Object.keys(parseLock(built.text).dependencies).sort(), [CODEQL, ZIZMOR].sort());
});

test("write-lock: a bumped composite with nested uses: keeps the old entry and warns on every run", () => {
  const existing = lockText(
    lockEntry(CODEQL, "v4.31.9", ids(5, 6)),
    lockEntry(ZIZMOR, "v0.9.2", `${ids(7, 8)}        uses:\n            - '${CODEQL}'\n`),
  );
  const bumped = "zizmorcore/zizmor-action@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const pins = [{ uses: bumped, version: "v0.9.3", from: WF }];
  const built = buildLock(pins, existing);
  assert.deepEqual(built.dropped, []);
  assert.deepEqual(built.nestedUnknown, [bumped]);
  const deps = parseLock(built.text).dependencies;
  assert.deepEqual(Object.keys(deps).sort(), [CODEQL, ZIZMOR, bumped].sort());
  assert.equal(deps[bumped].owner_id, 7);
  assert.equal(deps[bumped].uses, undefined, "nested uses: aren't copied from the old version");
  // The next run still knows, so the warning can't be lost.
  assert.deepEqual(buildLock(pins, built.text).nestedUnknown, [bumped]);
  // Once gh actions-lock lists the new nested actions, the old entry goes.
  const refreshed = built.text.replace(
    `    '${bumped}':\n        ref: 'v0.9.3'\n        commit: 'sha1-${bumped.split("@")[1]}'\n${ids(7, 8)}`,
    `    '${bumped}':\n        ref: 'v0.9.3'\n        commit: 'sha1-${bumped.split("@")[1]}'\n${ids(7, 8)}        uses:\n            - '${CODEQL}'\n`,
  );
  assert.notEqual(refreshed, built.text);
  const after = buildLock(pins, refreshed);
  assert.deepEqual(after.dropped, [ZIZMOR]);
  assert.deepEqual(after.nestedUnknown, []);
});

test("write-lock: IDs also come from a kept entry of the same repository", () => {
  const kept = "actions/checkout@1111111111111111111111111111111111111111";
  const added = "actions/checkout@2222222222222222222222222222222222222222";
  const existing = lockText(lockEntry(kept, "v6.0.0", ids(44036562, 197814629)));
  const built = buildLock(
    [
      { uses: kept, version: "v6.0.0", from: WF },
      { uses: added, version: "v7.0.0", from: ".github/workflows/other.yml" },
    ],
    existing,
  );
  const deps = parseLock(built.text).dependencies;
  assert.equal(deps[added].owner_id, 44036562);
  assert.equal(deps[added].repo_id, 197814629);
  // A sub-path action of another repository doesn't lend its IDs.
  const other = buildLock(
    [{ uses: "github/codeql-action-x/init@3333333333333333333333333333333333333333", version: "v1", from: WF }],
    lockText(lockEntry(CODEQL, "v4.31.9", ids(5, 6))),
  );
  assert.equal(Object.values(parseLock(other.text).dependencies)[0].owner_id, undefined);
});

test("CLI: a warning prints even when lint fails", () => {
  const root = tempRoot();
  const generated = passingTree(root);
  const bumped = "zizmorcore/zizmor-action@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  write(
    root,
    ".github/workflows/actions.lock",
    `${generated.lock}${lockEntry(CODEQL, "v4.31.9", ids(5, 6))}${lockEntry(ZIZMOR, "v0.9.2", `${ids(7, 8)}        uses:\n            - '${CODEQL}'\n`)}`,
  );
  write(root, ".github/workflows/zz.yml", `name: zz\non: push\npermissions: {}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ${bumped} # v0.9.3\n`);
  const r = spawnSync(process.execPath, [script, root], { encoding: "utf8" });
  assert.match(r.stderr, /::warning::\.github\/workflows\/actions\.lock: zizmorcore\/zizmor-action@a{40} lists no nested actions/);
});

test("verify: an unused dependency entry fails", () => {
  const root = tempRoot();
  const generated = passingTree(root);
  write(
    root,
    ".github/workflows/actions.lock",
    `${generated.lock}${lockEntry(OLD_LOGIN, "v3.1.0", ids(6844498, 210798615))}`,
  );
  const result = lintRepo(root);
  assert.ok(
    result.errors.some((error) => error === `.github/workflows/actions.lock: unused dependency ${OLD_LOGIN} (no job or step uses: pins it); run node scripts/lint-contract.mjs --write-lock`),
    result.errors.join("\n"),
  );
  assert.deepEqual(lintRepo(root, { writeLock: true }).errors, []);
  assert.deepEqual(lintRepo(root).errors, []);
});

test("write-lock: pruning waits while a pin can't be collected", () => {
  const existing = lockText(lockEntry(OLD_LOGIN, "v3.1.0", ids(6844498, 210798615)));
  const built = buildLock([], existing, { prune: false });
  assert.deepEqual(built.dropped, []);
  assert.ok(parseLock(built.text).dependencies[OLD_LOGIN]);
  // Through lintRepo: a pin without a version comment is a collect error.
  const root = tempRoot();
  const generated = passingTree(root);
  write(root, ".github/workflows/actions.lock", `${generated.lock}${lockEntry(OLD_LOGIN, "v3.1.0", ids(6844498, 210798615))}`);
  write(root, ".github/workflows/zz.yml", `name: zz\non: push\npermissions: {}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ${OLD_LOGIN}\n`);
  const result = lintRepo(root, { writeLock: true });
  assert.ok(result.errors.length > 0);
  assert.ok(parseLock(readFileSync(join(root, ".github/workflows/actions.lock"), "utf8")).dependencies[OLD_LOGIN]);
  assert.equal(lintRepo(root).errors.some((error) => error.includes("unused dependency")), false);
});

test("write-lock: another action of the same repository isn't an older version", () => {
  const sub = "foo/bar/sub@4444444444444444444444444444444444444444";
  const top = "foo/bar@5555555555555555555555555555555555555555";
  const child = "foo/child@6666666666666666666666666666666666666666";
  const existing = lockText(
    lockEntry(child, "v1", ids(1, 2)),
    lockEntry(top, "v1", `${ids(3, 4)}        uses:\n            - '${child}'\n`),
  );
  const built = buildLock([{ uses: sub, version: "v2", from: WF }], existing);
  assert.deepEqual(built.nestedUnknown, []);
  assert.deepEqual(built.dropped, [child, top].sort());
  assert.equal(parseLock(built.text).dependencies[sub].owner_id, 3, "IDs still come from the repository");
});

test("write-lock: an empty nested entry a kept composite lists stays", () => {
  const existing = `${lockText(lockEntry(ZIZMOR, "v0.9.2", `${ids(7, 8)}        uses:\n            - '${CODEQL}'\n`))}    '${CODEQL}':\n`;
  const built = buildLock([{ uses: ZIZMOR, version: "v0.9.2", from: WF }], existing);
  assert.deepEqual(built.dropped, []);
  assert.ok(CODEQL in parseLock(built.text).dependencies);
});

test("write-lock: an empty entry in the old lock doesn't crash", () => {
  const existing = `${lockText()}    '${OLD_LOGIN}':\n`;
  const built = buildLock([{ uses: NEW_LOGIN, version: "v3.1.1", from: WF }], existing);
  assert.deepEqual(built.dropped, [OLD_LOGIN]);
  assert.equal(parseLock(built.text).dependencies[NEW_LOGIN].owner_id, undefined);
});

test("write-lock: a partial bump of a composite with nested uses: warns too", () => {
  const existing = lockText(
    lockEntry(CODEQL, "v4.31.9", ids(5, 6)),
    lockEntry(ZIZMOR, "v0.9.2", `${ids(7, 8)}        uses:\n            - '${CODEQL}'\n`),
  );
  const bumped = "zizmorcore/zizmor-action@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const built = buildLock(
    [
      { uses: bumped, version: "v0.9.3", from: WF },
      { uses: ZIZMOR, version: "v0.9.2", from: ".github/workflows/other.yml" },
    ],
    existing,
  );
  assert.deepEqual(built.nestedUnknown, []);
  assert.deepEqual(built.nestedPartial, [bumped]);
  assert.deepEqual(built.dropped, []);
  // Two new versions of an unpinned older one are both ordinary bumps.
  const two = buildLock(
    [
      { uses: bumped, version: "v0.9.3", from: WF },
      { uses: "zizmorcore/zizmor-action@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", version: "v0.9.4", from: ".github/workflows/other.yml" },
    ],
    existing,
  );
  assert.equal(two.nestedUnknown.length, 2);
  assert.deepEqual(two.nestedPartial, []);
  // Not pruning (a collect error) doesn't make the old version pinned.
  const noPrune = buildLock([{ uses: bumped, version: "v0.9.3", from: WF }], existing, { prune: false });
  assert.deepEqual(noPrune.nestedUnknown, [bumped]);
  assert.deepEqual(noPrune.nestedPartial, []);
  // Once only one version is pinned, it's an ordinary bump.
  assert.deepEqual(buildLock([{ uses: bumped, version: "v0.9.3", from: WF }], built.text).nestedUnknown, [bumped]);
});

test("write-lock: IDs prefer the entry being replaced over a kept one", () => {
  const kept = "actions/checkout@1111111111111111111111111111111111111111";
  const gone = "actions/checkout@2222222222222222222222222222222222222222";
  const added = "actions/checkout@3333333333333333333333333333333333333333";
  const existing = lockText(lockEntry(kept, "v6.0.0", ids(1, 2)), lockEntry(gone, "v6.1.0", ids(3, 4)));
  const built = buildLock(
    [
      { uses: kept, version: "v6.0.0", from: WF },
      { uses: added, version: "v7.0.0", from: ".github/workflows/other.yml" },
    ],
    existing,
  );
  assert.deepEqual(built.dropped, [gone]);
  assert.equal(parseLock(built.text).dependencies[added].owner_id, 3);
});

test("write-lock: a lock that isn't valid YAML is not overwritten", () => {
  const root = tempRoot();
  const generated = passingTree(root);
  const broken = `${generated.lock}garbage: [unclosed\n`;
  write(root, ".github/workflows/actions.lock", broken);
  const result = lintRepo(root, { writeLock: true });
  assert.ok(result.errors.some((error) => error.includes("not a readable lock")), result.errors.join("\n"));
  assert.equal(readFileSync(join(root, ".github/workflows/actions.lock"), "utf8"), broken);
  // A lock that parses but has the wrong shape can't be read either.
  const listed = `${LOCK_HEADER}\nversion: 'v0.0.3'\nworkflows: {}\ndependencies:\n    - '${OLD_LOGIN}'\n`;
  assert.equal(buildLock([], listed).unreadable, true);
  assert.equal(buildLock([], "- a\n").unreadable, true);
  assert.equal(buildLock([], generated.lock).unreadable, false);
  // Empty or comment-only is a lock to regenerate, not an unreadable one.
  assert.equal(buildLock([], "\n").unreadable, false);
  assert.equal(buildLock([], `${LOCK_HEADER}\n`).unreadable, false);
  // .github#405: dependencies null or missing next to stray top-level keys
  // (dedented entries, a misspelled key) can't be read either; the lock
  // this lint writes for no pins (dependencies: null) can.
  const head = `${LOCK_HEADER}\nversion: 'v0.0.3'\nworkflows:\n`;
  const dedented = generated.lock.replace(/^ {4}(?=\S)/gm, "");
  assert.notEqual(dedented, generated.lock);
  assert.equal(buildLock([], dedented).unreadable, true);
  assert.equal(buildLock([], generated.lock.replace("dependencies:", "dependecies:")).unreadable, true);
  assert.equal(buildLock([], head).unreadable, true);
  assert.equal(buildLock([], `${head}dependencies:\n`).unreadable, false);
  assert.equal(buildLock([], buildLock([], "").text).unreadable, false);
  // A repeated key hides the first copy: a second dependencies: (a hand
  // paste or a merge), or both sides of a conflict on one entry.
  const deps = generated.lock.indexOf("dependencies:\n") + "dependencies:\n".length;
  const entries = generated.lock.slice(deps);
  const firstEntry = entries.slice(0, entries.search(/\n {4}'/) + 1 || entries.length);
  assert.equal(buildLock([], `${generated.lock}dependencies:\n${firstEntry}`).unreadable, true);
  assert.equal(buildLock([], `${generated.lock}${firstEntry}`).unreadable, true);
  write(root, ".github/workflows/actions.lock", dedented);
  assert.ok(lintRepo(root, { writeLock: true }).errors.some((error) => error.includes("not a readable lock")));
  assert.equal(readFileSync(join(root, ".github/workflows/actions.lock"), "utf8"), dedented);
});
