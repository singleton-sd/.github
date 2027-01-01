#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  NOT_RUNNER_INPUTS,
  SHARED_RUNNER_INPUTS,
  checkRunnerPolicy,
  expandMatrix,
  isHosted,
  loadAllowlist,
  main,
  publicOnly,
  releaseJobs,
  runnerLabels,
} from "./check-runner-policy.mjs";
import { runnerCommands } from "./workflow-command.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ALLOW = [
  { repo: "singleton-sd/app", workflow: "ci.yml", job: "image", reason: "docker" },
  { repo: "*", workflow: "ci.yml", job: "image-test", reason: "template docker" },
];

function git(root, ...args) {
  const proc = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  assert.equal(proc.status, 0, proc.stderr);
  return proc.stdout.trim();
}

function repo() {
  const root = mkdtempSync(join(tmpdir(), "runner-policy-"));
  git(root, "init", "-q");
  git(root, "config", "user.email", "t@example.invalid");
  git(root, "config", "user.name", "t");
  return root;
}

function write(root, rel, contents) {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function commit(root) {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "c", "--allow-empty");
  return git(root, "rev-parse", "HEAD");
}

function wf(jobs) {
  return `name: ci\non:\n  pull_request:\npermissions: {}\njobs:\n${jobs}`;
}

const job = (id, runsOn) => `  ${id}:\n    runs-on: ${runsOn}\n    steps:\n      - run: echo\n`;

test("runnerLabels reads strings, lists and group objects, and skips expressions", () => {
  assert.deepEqual(runnerLabels("ubuntu-latest"), ["ubuntu-latest"]);
  assert.deepEqual(runnerLabels(["self-hosted", "singleton-ci"]), ["self-hosted", "singleton-ci"]);
  assert.deepEqual(runnerLabels({ group: "g", labels: "ubuntu-24.04" }), ["ubuntu-24.04"]);
  assert.equal(runnerLabels("${{ fromJSON(inputs.runs_on) }}"), null);
  assert.equal(isHosted(["ubuntu-24.04-arm"]), true);
  assert.equal(isHosted(["macos-15"]), true);
  assert.equal(isHosted(["self-hosted", "linux", "arm64", "singleton-ci"]), false);
  assert.equal(isHosted(null), false);
});

test("public or unknown visibility is skipped", () => {
  const root = repo();
  write(root, ".github/workflows/ci.yml", wf(job("a", "ubuntu-latest")));
  for (const visibility of ["false", ""]) {
    const result = checkRunnerPolicy(root, { repo: "o/r", private: visibility, allowlist: ALLOW });
    assert.ok(result.skipped);
    assert.equal(result.errors.length, 0);
  }
});

test("a PR that adds a hosted job fails", () => {
  const root = repo();
  write(root, ".github/workflows/ci.yml", wf(job("a", "[self-hosted, linux, arm64, singleton-ci]")));
  const base = commit(root);
  write(root, ".github/workflows/ci.yml",
    wf(job("a", "[self-hosted, linux, arm64, singleton-ci]") + job("b", "ubuntu-latest")));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", baseSha: base, allowlist: ALLOW });
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /job b runs on GitHub-hosted ubuntu-latest/);
});

test("a PR that switches a job to hosted, or adds a new hosted workflow, fails", () => {
  const root = repo();
  write(root, ".github/workflows/ci.yml", wf(job("a", "[self-hosted, linux, arm64, singleton-ci]")));
  const base = commit(root);
  write(root, ".github/workflows/ci.yml", wf(job("a", "ubuntu-latest")));
  write(root, ".github/workflows/new.yml", wf(job("n", "windows-latest")));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", baseSha: base, allowlist: ALLOW });
  assert.equal(result.errors.length, 2);
});

test("an unchanged hosted job is only a warning", () => {
  const root = repo();
  write(root, ".github/workflows/ci.yml", wf(job("old", "ubuntu-latest")));
  const base = commit(root);
  write(root, ".github/workflows/ci.yml", wf(job("old", "ubuntu-latest") + job("x", "[self-hosted, singleton-ci]")));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", baseSha: base, allowlist: ALLOW });
  assert.equal(result.errors.length, 0);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /existing job/);
});

test("allow-listed hosted jobs pass, by repo or by template wildcard", () => {
  const root = repo();
  const base = commit(root);
  write(root, ".github/workflows/ci.yml", wf(job("image", "ubuntu-latest") + job("image-test", "ubuntu-latest")));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "Singleton-SD/App", private: "true", baseSha: base, allowlist: ALLOW });
  assert.equal(result.errors.length, 0);
  assert.equal(result.allowed.length, 2);
  const other = checkRunnerPolicy(root, { repo: "singleton-sd/other", private: "true", baseSha: base, allowlist: ALLOW });
  assert.equal(other.errors.length, 1);
  assert.match(other.errors[0], /job image runs/);
});

test("expression runs-on warns; a plain reusable-workflow call is not flagged", () => {
  const root = repo();
  const base = commit(root);
  write(root, ".github/workflows/ci.yml",
    wf(job("e", "${{ fromJSON(inputs.runs_on) }}") +
      "  r:\n    uses: singleton-sd/.github/.github/workflows/security-scan.yml@v1\n"));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", baseSha: base, allowlist: ALLOW });
  assert.equal(result.errors.length, 0);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /job e sets its runner with an expression/);
});

test("a new shared-workflow call with a hosted runs_on fails", () => {
  const root = repo();
  const base = commit(root);
  write(root, ".github/workflows/ci.yml", wf(
    "  verify:\n    uses: singleton-sd/.github/.github/workflows/app-verify.yml@v1\n" +
    "    with:\n      runs_on: '[\"ubuntu-latest\"]'\n"));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", baseSha: base, allowlist: ALLOW });
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /job verify runs on GitHub-hosted ubuntu-latest/);
});

test("a new shared-workflow call with a hosted docker_runs_on fails", () => {
  const root = repo();
  const base = commit(root);
  write(root, ".github/workflows/ci.yml", wf(
    "  verify:\n    uses: singleton-sd/.github/.github/workflows/app-verify.yml@v1\n" +
    "    with:\n      postgres: true\n      docker_runs_on: '[\"ubuntu-latest\"]'\n"));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", baseSha: base, allowlist: ALLOW });
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /job verify runs on GitHub-hosted ubuntu-latest/);
});

test("an OS label next to self-hosted is not GitHub-hosted", () => {
  const root = repo();
  const base = commit(root);
  write(root, ".github/workflows/ci.yml", wf(job("s", "[self-hosted, linux, ubuntu-24.04]")));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", baseSha: base, allowlist: ALLOW });
  assert.equal(result.errors.length + result.warnings.length, 0);
});

test("bumping the image of a job that was already hosted only warns", () => {
  const root = repo();
  write(root, ".github/workflows/ci.yml", wf(job("b", "ubuntu-22.04")));
  const base = commit(root);
  write(root, ".github/workflows/ci.yml", wf(job("b", "ubuntu-24.04")));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", baseSha: base, allowlist: ALLOW });
  assert.equal(result.errors.length, 0);
  assert.equal(result.warnings.length, 1);
});

test("an unreadable base commit is an error, not a new job", () => {
  const root = repo();
  write(root, ".github/workflows/ci.yml", wf(job("old", "ubuntu-latest")));
  commit(root);
  const result = checkRunnerPolicy(root, {
    repo: "o/r", private: "true", baseSha: "0".repeat(40), allowlist: ALLOW,
  });
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /cannot read the base commit/);
});

test("a scan root below the repository top level reads the base by its real path", () => {
  const root = repo();
  write(root, "sub/.github/workflows/ci.yml", wf(job("old", "ubuntu-latest")));
  const base = commit(root);
  write(root, "sub/.github/workflows/ci.yml", wf(job("old", "ubuntu-latest") + job("y", "[self-hosted, singleton-ci]")));
  commit(root);
  const result = checkRunnerPolicy(join(root, "sub"), { repo: "o/r", private: "true", baseSha: base, allowlist: ALLOW });
  assert.equal(result.errors.length, 0);
  assert.equal(result.warnings.length, 1);
});

test("without a base (push), hosted jobs are warnings", () => {
  const root = repo();
  write(root, ".github/workflows/ci.yml", wf(job("a", "ubuntu-latest")));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", allowlist: ALLOW });
  assert.equal(result.errors.length, 0);
  assert.equal(result.warnings.length, 1);
});

test("the shipped allow-list loads and every entry has a reason", () => {
  const entries = loadAllowlist(join(HERE, "runner-allowlist.json"));
  assert.ok(entries.length > 0);
  for (const entry of entries) {
    assert.ok(entry.reason.length > 10, `${entry.repo} ${entry.workflow} ${entry.job}`);
  }
});

test("an allow-list entry without a reason is rejected", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-allow-"));
  write(root, "a.json", JSON.stringify({ jobs: [{ repo: "*", workflow: "ci.yml", job: "x" }] }));
  assert.throws(() => loadAllowlist(join(root, "a.json")), /needs a non-empty reason/);
});

test("main exits 1 on errors and writes the JSON summary", () => {
  const root = repo();
  const base = commit(root);
  write(root, ".github/workflows/ci.yml", wf(job("b", "ubuntu-latest")));
  commit(root);
  const out = join(root, "out.json");
  const code = main(["--root", root, "--repo", "o/r", "--private", "true", "--base-sha", base,
    "--allowlist", join(HERE, "runner-allowlist.json"), "--json-out", out]);
  assert.equal(code, 1);
  assert.equal(main(["--bogus"]), 2);
});

test("publicOnly accepts only conditions that stay false without a repository", () => {
  assert.equal(publicOnly("github.event.repository.visibility == 'public'"), true);
  assert.equal(publicOnly("${{ github.event_name == 'push' && github.event.repository.visibility == 'public' }}"), true);
  assert.equal(publicOnly("format('{0}', github.event.repository.private) == 'false'"), true);
  // True on schedule events (no repository): not exempt.
  assert.equal(publicOnly("!github.event.repository.private"), false);
  assert.equal(publicOnly("github.event.repository.private == false"), false);
  // An || can make it true in a private repo.
  assert.equal(publicOnly("github.event.repository.visibility == 'public' || always()"), false);
  assert.equal(publicOnly(undefined), false);
  assert.equal(publicOnly(true), false);
});

test("a new hosted job that runs only in public repos is not flagged", () => {
  const root = repo();
  write(root, ".github/workflows/ci.yml", wf(job("a", "[self-hosted, linux, arm64, singleton-ci]")));
  const base = commit(root);
  const pub = "  pub:\n    if: ${{ github.event.repository.visibility == 'public' }}\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n";
  const neg = "  neg:\n    if: ${{ !github.event.repository.private }}\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n";
  write(root, ".github/workflows/ci.yml", wf(job("a", "[self-hosted, linux, arm64, singleton-ci]") + pub + neg));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", baseSha: base, allowlist: ALLOW });
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /job neg runs on GitHub-hosted/);
});

// .github#183: the singleton-release runner is only for the credential jobs
// of this repo's shared workflows.
test("#183: a caller job on singleton-release fails, new or existing, PR or push, allow-listed or not", () => {
  const root = repo();
  write(root, ".github/workflows/ci.yml", wf(job("publish", "[self-hosted, linux, arm64, singleton-release]")));
  const base = commit(root);
  // Existing at the base, and allow-listed: still an error.
  const listed = [{ repo: "o/r", workflow: "ci.yml", job: "publish", reason: "no" }];
  const pr = checkRunnerPolicy(root, { repo: "o/r", private: "true", baseSha: base, allowlist: listed });
  assert.equal(pr.errors.length, 1);
  assert.match(pr.errors[0], /^\.github\/workflows\/ci\.yml: job publish asks for the singleton-release runner \(runs-on\)\. That runner is only for the credential jobs of singleton-sd\/\.github's shared workflows \(\.github#183/);
  assert.equal(pr.warnings.length, 0);
  // A push (no base) fails too.
  assert.equal(checkRunnerPolicy(root, { repo: "o/r", private: "true", allowlist: ALLOW }).errors.length, 1);
  // main exits 1.
  const allow = join(mkdtempSync(join(tmpdir(), "runner-allow-")), "allow.json");
  writeFileSync(allow, JSON.stringify({ jobs: [] }));
  const { log } = console;
  const lines = [];
  console.log = (l) => lines.push(l);
  try {
    assert.equal(main(["--root", root, "--repo", "o/r", "--private", "true", "--allowlist", allow]), 1);
  } finally {
    console.log = log;
  }
  assert.match(lines.join("\n"), /::error::.*singleton-release/);
});

test("#484: sync_runs_on counts like runs_on", () => {
  const run = (value) => {
    const root = repo();
    const base = commit(root);
    write(root, ".github/workflows/ci.yml", wf(
      "  a:\n    uses: singleton-sd/.github/.github/workflows/db-template-sync.yml@v1\n" +
      `    with:\n      runs_on: '["self-hosted","linux","amd64","singleton-home-1"]'\n      sync_runs_on: '${value}'\n`));
    commit(root);
    return checkRunnerPolicy(root, { repo: "o/r", private: "true", baseSha: base, allowlist: ALLOW });
  };
  assert.match(run('["ubuntu-latest"]').errors[0], /job a runs on GitHub-hosted ubuntu-latest/);
  assert.match(run('["self-hosted","linux"]').errors[0], /no pool label \(with\.sync_runs_on\)/);
  assert.match(run('["singleton-release"]').errors[0], /singleton-release runner \(with\.sync_runs_on\)/);
  assert.equal(run("not json").warnings.length, 1);
  assert.equal(run("${{ inputs.x }}").warnings.length, 1);
  const ok = run('["singleton-token"]');
  assert.deepEqual([ok.errors, ok.warnings], [[], []]);
});

test("#484: a runner input that cannot be read does not hide a hosted one", () => {
  for (const [hosted, unread] of [["runs_on", "sync_runs_on"], ["docker_runs_on", "runs_on"], ["sync_runs_on", "docker_runs_on"]]) {
    const root = repo();
    const base = commit(root);
    write(root, ".github/workflows/ci.yml", wf(
      "  a:\n    uses: singleton-sd/.github/.github/workflows/db-template-sync.yml@v1\n" +
      `    with:\n      ${hosted}: '["ubuntu-latest"]'\n      ${unread}: \${{ vars.X }}\n`));
    commit(root);
    const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", baseSha: base, allowlist: ALLOW });
    assert.match(result.errors[0] ?? "", /job a runs on GitHub-hosted ubuntu-latest/, hosted);
    assert.match(result.warnings.join("\n"), /job a sets its runner with an expression/, unread);
    const listed = [{ repo: "o/r", workflow: "ci.yml", job: "a", reason: "test" }];
    const allowed = checkRunnerPolicy(root, { repo: "o/r", private: "true", baseSha: base, allowlist: listed });
    assert.deepEqual([allowed.errors.length, allowed.allowed.length, allowed.warnings.length], [0, 1, 1], unread);
  }
});

test("#484: every runner input of the shared workflows is checked", () => {
  const dir = new URL("../.github/workflows/", import.meta.url);
  const found = new Set();
  for (const file of readdirSync(dir)) {
    for (const [, key] of readFileSync(new URL(file, dir), "utf8").matchAll(/^      (\w*runs_on):$/gm)) {
      if (!NOT_RUNNER_INPUTS.has(key)) found.add(key);
    }
  }
  assert.deepEqual([...found].sort(), [...SHARED_RUNNER_INPUTS].sort());
});

test("#530: migrate_runs_on is not a runner of the gate jobs", () => {
  assert.ok(NOT_RUNNER_INPUTS.has("migrate_runs_on"));
  const root = repo();
  const base = commit(root);
  write(root, ".github/workflows/ci.yml", wf(
    "  gate:\n    uses: singleton-sd/.github/.github/workflows/db-deploy-gate.yml@v1\n" +
    "    with:\n      migrate_runs_on: '[\"self-hosted\",\"linux\",\"arm64\",\"singleton-oracle\",\"tenancy-db\"]'\n"));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", baseSha: base, allowlist: ALLOW });
  assert.deepEqual([result.errors, result.warnings], [[], []]);
});

test("#183: the label is caught in every form a caller can write", () => {
  const forms = {
    string: job("a", "singleton-release"),
    upper: job("a", "[self-hosted, SINGLETON-RELEASE]"),
    group: "  a:\n    runs-on:\n      group: g\n      labels: [self-hosted, singleton-release]\n    steps:\n      - run: echo\n",
    expression: job("a", "${{ fromJSON('[\"self-hosted\",\"singleton-release\"]') }}"),
    matrix:
      "  a:\n    strategy:\n      matrix:\n        runner: [singleton-home-1, singleton-release]\n" +
      "    runs-on: [self-hosted, '${{ matrix.runner }}']\n    steps:\n      - run: echo\n",
    runs_on:
      "  a:\n    uses: singleton-sd/.github/.github/workflows/app-verify.yml@v1\n" +
      "    with:\n      runs_on: '[\"self-hosted\",\"linux\",\"arm64\",\"singleton-release\"]'\n",
    docker_runs_on:
      "  a:\n    uses: singleton-sd/.github/.github/workflows/app-verify.yml@v1\n" +
      "    with:\n      docker_runs_on: '[\"self-hosted\",\"singleton-release\"]'\n",
    ciRunner: "  a:\n    uses: ./.github/workflows/x.yml\n    with:\n      ci_runner: singleton-release\n",
    ciRunnerMatrix:
      "  a:\n    strategy:\n      matrix:\n        r: [singleton-release]\n    uses: ./.github/workflows/x.yml\n    with:\n      ci_runner: '${{ matrix.r }}'\n",
    camelInput:
      "  a:\n    uses: ./.github/workflows/x.yml\n    with:\n      runsOn: '[\"self-hosted\",\"singleton-release\"]'\n",
    matrixOtherKeyDynamic:
      "  a:\n    strategy:\n      matrix:\n        node: ${{ fromJSON(inputs.n) }}\n        r: [[self-hosted, singleton-release]]\n" +
      "    runs-on: ${{ matrix.r }}\n    steps:\n      - run: echo\n",
    matrixObjectLabel:
      "  a:\n    strategy:\n      matrix:\n        r: [{ labels: [self-hosted, singleton-release] }]\n" +
      "    runs-on:\n      labels: '${{ matrix.r }}'\n    steps:\n      - run: echo\n",
    groupName: "  a:\n    runs-on:\n      group: singleton-release\n    steps:\n      - run: echo\n",
    matrixGroupRow:
      "  a:\n    strategy:\n      matrix:\n        r: [{ group: singleton-release }]\n" +
      "    runs-on: ${{ matrix.r }}\n    steps:\n      - run: echo\n",
    matrixGroupAndLabel:
      "  a:\n    strategy:\n      matrix:\n        g: [singleton-release]\n        l: [self-hosted]\n" +
      "    runs-on:\n      group: '${{ matrix.g }}'\n      labels: ['${{ matrix.l }}']\n    steps:\n      - run: echo\n",
    matrixGroupName:
      "  a:\n    strategy:\n      matrix:\n        g: [ubuntu-runners, singleton-release]\n" +
      "    runs-on:\n      group: '${{ matrix.g }}'\n    steps:\n      - run: echo\n",
    public_only:
      "  a:\n    if: github.event.repository.visibility == 'public'\n    runs-on: [self-hosted, singleton-release]\n    steps:\n      - run: echo\n",
  };
  const where = { matrix: "strategy", matrixGroupRow: "strategy", matrixGroupName: "strategy", matrixGroupAndLabel: "strategy", camelInput: "with.runsOn", ciRunner: "with.ci_runner", ciRunnerMatrix: "strategy", matrixOtherKeyDynamic: "strategy", matrixObjectLabel: "strategy", runs_on: "with.runs_on", docker_runs_on: "with.docker_runs_on" };
  for (const [name, text] of Object.entries(forms)) {
    const root = repo();
    write(root, ".github/workflows/ci.yml", wf(text));
    commit(root);
    const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", allowlist: ALLOW });
    assert.equal(result.errors.length, 1, `${name}: ${JSON.stringify(result)}`);
    assert.match(result.errors[0], new RegExp(`job a asks for the singleton-release runner \\(${where[name] ?? "runs-on"}\\)`), name);
  }
});

test("#183: shared-workflow callers and other self-hosted jobs still pass", () => {
  const root = repo();
  const base = commit(root);
  write(root, "workflow-templates/lib.yml", wf(
    "  publish:\n    uses: singleton-sd/.github/.github/workflows/lib-publish.yml@v1\n    secrets:\n      NPM_TOKEN: x\n" +
      "  verify:\n    uses: singleton-sd/.github/.github/workflows/app-verify.yml@v1\n" +
      "    with:\n      runs_on: '[\"self-hosted\",\"linux\",\"amd64\",\"singleton-home-1\"]'\n" +
      job("build", "[self-hosted, linux, arm64, singleton-ci]") +
      // The word in a step is not a runner request.
      "  note:\n    runs-on: [self-hosted, linux, amd64, singleton-home-1]\n    steps:\n      - run: echo singleton-release\n" +
      // A matrix that names it, with a fixed runner, cannot route there.
      "  m:\n    strategy:\n      matrix:\n        x: [singleton-release]\n    runs-on: [self-hosted, singleton-ci]\n    steps:\n      - run: echo\n"));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", baseSha: base, allowlist: ALLOW });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(releaseJobs({ jobs: null }), []);
  // Public or unknown visibility: skipped as before (the release runner's
  // group admits only private repositories).
  write(root, ".github/workflows/ci.yml", wf(job("p", "[self-hosted, singleton-release]")));
  commit(root);
  assert.equal(checkRunnerPolicy(root, { repo: "o/r", private: "false", allowlist: ALLOW }).errors.length, 0);
  assert.equal(checkRunnerPolicy(root, { repo: "o/r", private: "true", allowlist: ALLOW }).errors.length, 1);
});

test("#183: a runner request with no pool label fails; the JSON counts it", () => {
  const forms = {
    bare: job("a", "self-hosted"),
    generic: job("a", "[self-hosted, linux, arm64]"),
    runs_on:
      "  a:\n    uses: singleton-sd/.github/.github/workflows/app-verify.yml@v1\n" +
      "    with:\n      runs_on: '[\"self-hosted\",\"linux\",\"amd64\"]'\n",
    noSelfHosted: job("a", "[linux, ARM64]"),
    emptyGroup: "  a:\n    runs-on:\n      group: ''\n      labels: [self-hosted]\n    steps:\n      - run: echo\n",
  };
  for (const [name, text] of Object.entries(forms)) {
    const root = repo();
    write(root, ".github/workflows/ci.yml", wf(text));
    commit(root);
    const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", allowlist: ALLOW });
    assert.equal(result.errors.length, 1, `${name}: ${JSON.stringify(result)}`);
    assert.match(result.errors[0], /job a asks for a runner with no pool label \((runs-on|with\.runs_on|with\.docker_runs_on|with\.runner|strategy)\), so it could land on the singleton-release runner/, name);
    assert.equal(result.release, 1);
  }
  // A pool label, a hosted label or an expression is not this error; nor is
  // a matrix key the runner does not read, an exclude row, or a matrix value
  // joined with a pool label.
  const root = repo();
  write(root, ".github/workflows/ci.yml", wf(
    "  m1:\n    strategy:\n      matrix:\n        arch: [arm64, amd64]\n" +
      "    runs-on: [self-hosted, singleton-ci, '${{ matrix.arch }}']\n    steps:\n      - run: echo\n" +
      "  m2:\n    strategy:\n      matrix:\n        os: [linux, windows]\n        runner: [singleton-ci]\n" +
      "        exclude:\n          - runner: linux\n" +
      "    runs-on: [self-hosted, '${{ matrix.runner }}']\n    steps:\n      - run: echo\n" +
      "  w:\n    uses: ./.github/workflows/x.yml\n    with:\n      arch: arm64\n      runner: '[\"self-hosted\",\"singleton-ci\"]'\n" +
    // Hosted matrix forms that only use part of the expression.
    "  h1:\n    strategy:\n      matrix:\n        os: [ubuntu, windows, macos]\n" +
      "    runs-on: ${{ matrix.os }}-latest\n    steps:\n      - run: echo\n" +
      "  h2:\n    strategy:\n      matrix:\n        arch: [x64, arm64]\n" +
      "    runs-on: ${{ matrix.arch == 'arm64' && 'ubuntu-24.04-arm' || 'ubuntu-24.04' }}\n    steps:\n      - run: echo\n" +
      // A pool label next to a matrix arch, as a JSON runs_on or labels object.
      "  j:\n    strategy:\n      matrix:\n        arch: [amd64, arm64]\n" +
      "    uses: singleton-sd/.github/.github/workflows/app-verify.yml@v1\n" +
      "    with:\n      runs_on: '[\"self-hosted\",\"${{ matrix.arch }}\",\"singleton-home-1\"]'\n" +
      "  o:\n    strategy:\n      matrix:\n        arch: [amd64, arm64]\n" +
      "    runs-on:\n      labels: [self-hosted, singleton-home-1, '${{ matrix.arch }}']\n    steps:\n      - run: echo\n" +
      // A runner group is a pool (a GitHub-hosted larger-runner group too),
      // with or without generic labels, also as JSON.
      "  grp:\n    runs-on:\n      group: ubuntu-runners\n    steps:\n      - run: echo\n" +
      "  grpl:\n    runs-on:\n      group: some-group\n      labels: [linux]\n    steps:\n      - run: echo\n" +
      "  grpm:\n    strategy:\n      matrix:\n        g: [ubuntu-runners]\n" +
      "    runs-on:\n      group: '${{ matrix.g }}'\n    steps:\n      - run: echo\n" +
      "  grpml:\n    strategy:\n      matrix:\n        g: [pool]\n        l: [self-hosted]\n" +
      "    runs-on:\n      group: '${{ matrix.g }}'\n      labels: ['${{ matrix.l }}']\n    steps:\n      - run: echo\n" +
      // An include row that only extends combinations keeps their group.
      "  grpx:\n    strategy:\n      matrix:\n        g: [pool]\n        l: [self-hosted]\n        include:\n          - l: self-hosted\n            extra: 1\n" +
      "    runs-on:\n      group: '${{ matrix.g }}'\n      labels: ['${{ matrix.l }}']\n    steps:\n      - run: echo\n" +
      "  grpn:\n    runs-on:\n      group: 2024\n      labels: [self-hosted]\n    steps:\n      - run: echo\n" +
      "  rt:\n    uses: ./.github/workflows/build.yml\n    with:\n      runtime: linux\n      dry_run: x64\n      runner_os: linux\n      runnerArch: arm64\n      labels: linux\n      runner: linux\n" +
      // A field next to matrix.<key>.<field> is not a request.
      "  osm:\n    strategy:\n      matrix:\n        os: [linux, windows, macos]\n    uses: ./.github/workflows/build.yml\n    with:\n      runner: '${{ matrix.os }}'\n" +
      "  deep:\n    strategy:\n      matrix:\n        p: [{ label: singleton-home-1, note: 'not singleton-release' }]\n" +
      "    runs-on: [self-hosted, '${{ matrix.p.label }}']\n    steps:\n      - run: echo\n" +
      // A dynamic matrix stays an expression warning.
      "  dyn:\n    strategy:\n      matrix:\n        g: ${{ fromJSON(needs.a.outputs.groups) }}\n" +
      "    runs-on:\n      group: '${{ matrix.g }}'\n      labels: [self-hosted]\n    steps:\n      - run: echo\n" +
      // Include rows tie each group to its label: every real combination has a pool.
      "  rows:\n    strategy:\n      matrix:\n        include:\n          - g: pool\n            l: self-hosted\n          - l: singleton-home-1\n" +
      "    runs-on:\n      group: '${{ matrix.g }}'\n      labels: [self-hosted, '${{ matrix.l }}']\n    steps:\n      - run: echo\n" +
      "  grpj:\n    uses: singleton-sd/.github/.github/workflows/db-migrate.yml@v1\n" +
      "    with:\n      docker_runs_on: '{\"group\":\"g\"}'\n" +
      // The release App's bot name, or its slug in a non-runner input or a
      // matrix key the runner does not read, is not the runner label.
      "  bot:\n    uses: ./.github/workflows/x.yml\n    with:\n      skip_author: singleton-release[bot]\n      app_slug: singleton-release\n" +
      "  mb:\n    strategy:\n      matrix:\n        os: [ubuntu-latest]\n        bot: [singleton-release]\n" +
      "    runs-on: ${{ matrix.os }}\n    steps:\n      - run: echo\n" +
    job("p", "[self-hosted, linux, x64, tts-api-gpu]") +
      job("g", "{ group: g, labels: [singleton-ci] }") +
      job("e", "${{ fromJSON(inputs.runs_on) }}")));
  commit(root);
  const ok = checkRunnerPolicy(root, { repo: "o/r", private: "true", allowlist: ALLOW });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.release, 0);
  // --json-out carries releaseCount for security-scan.yml.
  write(root, ".github/workflows/r.yml", wf(job("r", "[self-hosted, singleton-release]")));
  commit(root);
  const dir = mkdtempSync(join(tmpdir(), "runner-json-"));
  writeFileSync(join(dir, "allow.json"), JSON.stringify({ jobs: [] }));
  const { log } = console;
  console.log = () => {};
  try {
    assert.equal(main(["--root", root, "--repo", "o/r", "--private", "true", "--allowlist", join(dir, "allow.json"), "--json-out", join(dir, "o.json")]), 1);
  } finally {
    console.log = log;
  }
  const out = JSON.parse(readFileSync(join(dir, "o.json"), "utf8"));
  assert.equal(out.releaseCount, 1);
  assert.equal(out.errorCount, 1);
});

test("#183: the label in any input of a reusable-workflow call fails, and --release-root covers the repo root", () => {
  const root = repo();
  write(root, ".github/workflows/ci.yml", wf(
    "  a:\n    uses: ./.github/workflows/x.yml\n    with:\n      labels: '[\"self-hosted\",\"singleton-release\"]'\n"));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", allowlist: ALLOW });
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /job a asks for the singleton-release runner \(with\.labels\)/);
  // A step input (not a reusable-workflow call) is not a runner request.
  const steps = repo();
  write(steps, ".github/workflows/ci.yml", wf(
    "  s:\n    runs-on: [self-hosted, singleton-ci]\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: singleton-release\n"));
  commit(steps);
  assert.deepEqual(checkRunnerPolicy(steps, { repo: "o/r", private: "true", allowlist: ALLOW }).errors, []);
  // working_directory pointing below the repo root: the repo's own
  // workflows are still checked for the release runner (once each).
  const top = repo();
  write(top, ".github/workflows/pub.yml", wf(job("p", "[self-hosted, singleton-release]")));
  write(top, "src/README.md", "x\n");
  commit(top);
  const sub = join(top, "src");
  assert.equal(checkRunnerPolicy(sub, { repo: "o/r", private: "true", allowlist: ALLOW }).errors.length, 0);
  const both = checkRunnerPolicy(sub, { repo: "o/r", private: "true", allowlist: ALLOW, releaseRoot: top });
  assert.equal(both.errors.length, 1);
  assert.match(both.errors[0], /^\.github\/workflows\/pub\.yml: job p asks for the singleton-release runner/);
  assert.equal(checkRunnerPolicy(top, { repo: "o/r", private: "true", allowlist: ALLOW, releaseRoot: top }).errors.length, 1);
});

test("a YAML parse error names the line in the file, or none (.github#504)", () => {
  const root = repo();
  write(root, ".github/workflows/a.yml", "on: push\njobs:\n  a: b: c\n");
  write(root, ".github/workflows/b.yml", "on: push\nx: 2026-13-45\n");
  const { errors } = checkRunnerPolicy(root, { repo: "o/r", private: "true", allowlist: ALLOW });
  assert.deepEqual(errors, [".github/workflows/a.yml: YAML parse error (line 3)", ".github/workflows/b.yml: YAML parse error"]);
});

test("#183: a workflow the check cannot parse is a warning, not a release error", () => {
  const top = repo();
  write(top, ".github/workflows/bad.yml", "jobs: [unclosed\n");
  write(top, "src/README.md", "x\n");
  commit(top);
  const result = checkRunnerPolicy(join(top, "src"), { repo: "o/r", private: "true", allowlist: ALLOW, releaseRoot: top });
  assert.equal(result.release, 0);
  assert.deepEqual(result.errors, []);
  assert.match(result.warnings.join("\n"), /bad\.yml: cannot be read, so the singleton-release runner check \(\.github#183\) could not check it/);
});

test("#183: a YAML date in a workflow is read, not failed closed", () => {
  const root = repo();
  write(root, ".github/workflows/ci.yml", "name: ci\non:\n  push:\nenv:\n  SINCE: 2026-01-01\n  2026-01-02: y\npermissions: {}\njobs:\n" +
    job("a", "[self-hosted, linux, amd64, singleton-home-1]"));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", allowlist: ALLOW, releaseRoot: root });
  assert.deepEqual(result.errors, []);
  assert.equal(result.release, 0);
});

test("#183: expandMatrix follows GitHub's include and exclude rules", () => {
  // GitHub docs example: include extends combinations it does not overwrite,
  // else becomes its own combination.
  const combos = expandMatrix({
    fruit: ["apple", "pear"],
    animal: ["cat", "dog"],
    include: [
      { color: "green" },
      { color: "pink", animal: "cat" },
      { fruit: "apple", shape: "circle" },
      { fruit: "banana" },
      { fruit: "banana", animal: "cat" },
    ],
  });
  assert.deepEqual(combos, [
    { fruit: "apple", animal: "cat", color: "pink", shape: "circle" },
    { fruit: "apple", animal: "dog", color: "green", shape: "circle" },
    { fruit: "pear", animal: "cat", color: "pink" },
    { fruit: "pear", animal: "dog", color: "green" },
    { fruit: "banana" },
    { fruit: "banana", animal: "cat" },
  ]);
  assert.deepEqual(expandMatrix({ os: ["a", "b"], exclude: [{ os: "a" }] }), [{ os: "b" }]);
  assert.equal(expandMatrix({ os: "${{ fromJSON(x) }}" }), null);
  assert.equal(expandMatrix({ include: "${{ fromJSON(x) }}" }), null);
  assert.deepEqual(expandMatrix({}), [{}]);
});

test("#183: an unresolvable runner expression warns and exits 0", () => {
  const root = repo();
  write(root, ".github/workflows/ci.yml", wf(
    job("e", "${{ fromJSON(needs.plan.outputs.runner) }}") +
      "  g:\n    runs-on:\n      group: '${{ inputs.group }}'\n      labels: [self-hosted]\n    steps:\n      - run: echo\n" +
      "  m:\n    strategy:\n      matrix:\n        r: ${{ fromJSON(inputs.runners) }}\n    runs-on: ${{ matrix.r }}\n    steps:\n      - run: echo\n" +
      "  i:\n    uses: ./.github/workflows/x.yml\n    with:\n      runner: ${{ inputs.runner }}\n"));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", allowlist: ALLOW, releaseRoot: root });
  assert.deepEqual(result.errors, []);
  assert.equal(result.release, 0);
  const warned = result.warnings.join("\n");
  for (const id of ["e", "g", "m", "i"]) {
    assert.match(warned, new RegExp(`job ${id} sets its runner`), id);
  }
  const dir = mkdtempSync(join(tmpdir(), "runner-warn-"));
  writeFileSync(join(dir, "allow.json"), JSON.stringify({ jobs: [] }));
  const lines = [];
  const { log } = console;
  console.log = (l) => lines.push(l);
  try {
    assert.equal(main(["--root", root, "--repo", "o/r", "--private", "true", "--allowlist", join(dir, "allow.json"), "--release-root", root, "--json-out", join(dir, "o.json")]), 0);
  } finally {
    console.log = log;
  }
  assert.match(lines.join("\n"), /::warning::.*job e sets its runner/);
  assert.equal(JSON.parse(readFileSync(join(dir, "o.json"), "utf8")).releaseCount, 0);
});

test("#183: unresolvable values stay warnings: release root, lost matrix values, expression excludes", () => {
  const top = repo();
  write(top, ".github/workflows/deploy.yml", wf(job("d", "${{ fromJSON(needs.plan.outputs.runner) }}")));
  write(top, "src/README.md", "x\n");
  commit(top);
  const sub = checkRunnerPolicy(join(top, "src"), { repo: "o/r", private: "true", allowlist: ALLOW, releaseRoot: top });
  assert.deepEqual(sub.errors, []);
  assert.match(sub.warnings.join("\n"), /deploy\.yml: job d sets its runner \(runs-on\) with an expression/);
  // Under the scan root, one warning (from the hosted check), not two.
  const once = checkRunnerPolicy(top, { repo: "o/r", private: "true", allowlist: ALLOW, releaseRoot: top });
  assert.equal(once.warnings.filter((w) => w.includes("job d")).length, 1);
  const root = repo();
  write(root, ".github/workflows/ci.yml", wf(
    "  a:\n    strategy:\n      matrix:\n        pool: ['[\"${{ inputs.pool }}\"]']\n" +
      "    runs-on: [self-hosted, '${{ fromJSON(matrix.pool) }}']\n    steps:\n      - run: echo\n" +
      "  b:\n    strategy:\n      matrix:\n        runner: [[self-hosted], [self-hosted, singleton-home-1]]\n        exclude:\n          - runner: ${{ fromJSON(inputs.skip) }}\n" +
      "    runs-on: ${{ matrix.runner }}\n    steps:\n      - run: echo\n" +
      "  c:\n    strategy:\n      matrix:\n        g: ['${{ inputs.g }}']\n" +
      "    runs-on:\n      group: '${{ matrix.g }}'\n      labels: [self-hosted]\n    steps:\n      - run: echo\n" +
      "  d:\n    strategy:\n      matrix:\n        r: [linux-pool, '${{ inputs.r }}']\n" +
      "    uses: ./.github/workflows/x.yml\n    with:\n      runner: '${{ matrix.r }}'\n"));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", allowlist: ALLOW, releaseRoot: root });
  assert.deepEqual(result.errors, []);
  assert.equal(result.release, 0);
  for (const id of ["a", "b", "c", "d"]) {
    assert.match(result.warnings.join("\n"), new RegExp(`job ${id} sets its runner`), id);
  }
});

test("#183: rule bounds: a generic runner input warns; a literal label in a partly dynamic matrix still fails", () => {
  const root = repo();
  write(root, ".github/workflows/ci.yml", wf(
    "  i:\n    uses: ./.github/workflows/x.yml\n    with:\n      runner: '[\"self-hosted\",\"linux\",\"arm64\"]'\n"));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", allowlist: ALLOW, releaseRoot: root });
  assert.deepEqual(result.errors, []);
  assert.match(result.warnings.join("\n"), /job i sets its runner \(with\.runner\)/);
  for (const [name, matrix] of [
    ["include", "        os: [singleton-release]\n        include:\n          - x: '${{ inputs.x }}'\n"],
    ["value", "        os: [singleton-release, '${{ inputs.x }}']\n"],
  ]) {
    const r = repo();
    write(r, ".github/workflows/ci.yml", wf("  a:\n    strategy:\n      matrix:\n" + matrix + "    runs-on: ${{ matrix.os }}\n    steps:\n      - run: echo\n"));
    commit(r);
    const got = checkRunnerPolicy(r, { repo: "o/r", private: "true", allowlist: ALLOW });
    assert.equal(got.release, 1, name);
    assert.match(got.errors[0], /job a asks for the singleton-release runner \(strategy\)/, name);
  }
});

test("#183: JSON is read only where GitHub reads it; runs_on means a runner only for the shared workflows", () => {
  const root = repo();
  write(root, ".github/workflows/ci.yml", wf(
    // One literal label no runner has: never reaches the release runner.
    "  lit:\n    runs-on: '[\"self-hosted\"]'\n    steps:\n      - run: echo\n" +
      "  mlit:\n    strategy:\n      matrix:\n        r: ['[\"self-hosted\"]']\n    runs-on: ${{ matrix.r }}\n    steps:\n      - run: echo\n" +
      // fromJSON of a value that is not JSON fails at run time: a warning.
      "  bad:\n    strategy:\n      matrix:\n        pool: [linux]\n    runs-on: [self-hosted, '${{ fromJSON(matrix.pool) }}']\n    steps:\n      - run: echo\n" +
      // A local workflow's own runs_on input: the called workflow decides.
      "  loc:\n    uses: ./.github/workflows/build.yml\n    with:\n      runs_on: linux\n" +
      "  locsh:\n    uses: ./.github/workflows/build.yml\n    with:\n      runs_on: self-hosted\n"));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", allowlist: ALLOW, releaseRoot: root });
  assert.deepEqual(result.errors, []);
  assert.equal(result.release, 0);
  const warned = result.warnings.join("\n");
  assert.match(warned, /job bad sets its runner/);
  assert.match(warned, /job locsh sets its runner \(with\.runs_on\)/);
  assert.doesNotMatch(warned, /job loc sets/);
});

test("#183: a no-pool request built from the matrix, or a matrix key some combination does not define, is a warning, not a release error", () => {
  const forms = {
    matrix:
      "  a:\n    strategy:\n      matrix:\n        runner: [[self-hosted, linux, amd64, singleton-home-1], [self-hosted]]\n" +
      "    runs-on: ${{ matrix.runner }}\n    steps:\n      - run: echo\n",
    fromJsonLower:
      "  a:\n    strategy:\n      matrix:\n        runner: ['[\"self-hosted\"]']\n" +
      "    runs-on: ${{ fromJson(matrix.runner) }}\n    steps:\n      - run: echo\n",
    matrixEmptyGroupRow:
      "  a:\n    strategy:\n      matrix:\n        g: ['', pool]\n        l: [self-hosted]\n" +
      "    runs-on:\n      group: '${{ matrix.g }}'\n      labels: ['${{ matrix.l }}']\n    steps:\n      - run: echo\n",
    matrixFromJsonLabel:
      "  a:\n    strategy:\n      matrix:\n        r: ['[\"self-hosted\"]']\n" +
      "    runs-on: ['${{ fromJSON(matrix.r) }}']\n    steps:\n      - run: echo\n",
    matrixUpper:
      "  a:\n    strategy:\n      matrix:\n        os: [self-hosted]\n" +
      "    runs-on: ${{ matrix.OS }}\n    steps:\n      - run: echo\n",
    matrixInclude:
      "  a:\n    strategy:\n      matrix:\n        include:\n          - runner: linux\n" +
      "    runs-on: ${{ matrix.runner }}\n    steps:\n      - run: echo\n",
    matrixIncludeNoGroup:
      "  a:\n    strategy:\n      matrix:\n        include:\n          - g: pool\n          - l: self-hosted\n" +
      "    runs-on:\n      group: '${{ matrix.g }}'\n      labels: ['${{ matrix.l }}']\n    steps:\n      - run: echo\n",
    matrixGroupOnlyInclude:
      "  a:\n    strategy:\n      matrix:\n        include:\n          - g: pool\n          - x: 1\n" +
      "    runs-on:\n      group: '${{ matrix.g }}'\n      labels: [self-hosted]\n    steps:\n      - run: echo\n",
    matrixNoKey:
      "  a:\n    strategy:\n      matrix:\n        os: [a]\n" +
      "    runs-on:\n      group: '${{ matrix.nokey }}'\n      labels: [self-hosted]\n    steps:\n      - run: echo\n",
    matrixOverwrite:
      "  a:\n    strategy:\n      matrix:\n        os: [a]\n        g: [pool]\n        l: [self-hosted]\n        include:\n          - os: b\n            l: self-hosted\n" +
      "    runs-on:\n      group: '${{ matrix.g }}'\n      labels: ['${{ matrix.l }}']\n    steps:\n      - run: echo\n",
    matrixExcludeInclude:
      "  a:\n    strategy:\n      matrix:\n        os: [a, b]\n        g: [pool]\n        exclude:\n          - os: a\n        include:\n          - os: a\n" +
      "    runs-on:\n      group: '${{ matrix.g }}'\n      labels: [self-hosted]\n    steps:\n      - run: echo\n",
  };
  for (const [name, text] of Object.entries(forms)) {
    const root = repo();
    write(root, ".github/workflows/ci.yml", wf(text));
    commit(root);
    const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", allowlist: ALLOW, releaseRoot: root });
    assert.deepEqual(result.errors, [], name);
    assert.equal(result.release, 0, name);
    assert.match(result.warnings.join("\n"), /job a sets its runner/, name);
  }
  // fromJSON() of a matrix value that is not a string fails at run time.
  const root = repo();
  write(root, ".github/workflows/ci.yml", wf(
    "  a:\n    strategy:\n      matrix:\n        r: [{ labels: [self-hosted] }]\n    runs-on: ${{ fromJSON(matrix.r) }}\n    steps:\n      - run: echo\n"));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", allowlist: ALLOW, releaseRoot: root });
  assert.deepEqual(result.errors, []);
  assert.match(result.warnings.join("\n"), /job a sets its runner/);
});

test("#183: a template with no pool label warns; a shared runs_on fromJSON cannot read warns", () => {
  const root = repo();
  write(root, "workflow-templates/ci.yml", wf(job("a", "[self-hosted, linux]")));
  write(root, ".github/workflows/ci.yml", wf(
    "  s:\n    uses: singleton-sd/.github/.github/workflows/lib-publish.yml@v1\n    with:\n      runs_on: self-hosted\n" +
      "  m:\n    strategy:\n      matrix:\n        r: [self-hosted]\n    uses: singleton-sd/.github/.github/workflows/lib-publish.yml@v1\n    with:\n      runs_on: ${{ matrix.r }}\n"));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", allowlist: ALLOW, releaseRoot: root });
  assert.equal(result.release, 0, JSON.stringify(result.errors));
  assert.match(result.warnings.join("\n"), /workflow-templates\/ci\.yml: job a asks for a runner with no pool label/);
  assert.match(result.warnings.join("\n"), /job m sets its runner/);
  assert.match(result.warnings.join("\n"), /job s sets its runner \(with\.runs_on\)/);
  // A nested folder's .github/workflows is not run by GitHub either.
  const top = repo();
  write(top, "services/api/.github/workflows/ci.yml", wf(job("n", "[self-hosted, linux]")));
  commit(top);
  const nested = checkRunnerPolicy(join(top, "services/api"), { repo: "o/r", private: "true", allowlist: ALLOW, releaseRoot: top });
  assert.equal(nested.release, 0, JSON.stringify(nested.errors));
  assert.match(nested.warnings.join("\n"), /job n asks for a runner with no pool label/);
});

test("#183: a label written literally in the matrix counts, whatever else the matrix holds; so does one in a file that cannot be parsed", () => {
  for (const [name, matrix] of [
    ["missing key", "        os: [x, y]\n        include:\n          - os: x\n            r: singleton-release\n"],
    ["excluded", "        r: [singleton-home-1, singleton-release]\n        exclude:\n          - r: singleton-release\n"],
  ]) {
    const r = repo();
    write(r, ".github/workflows/ci.yml", wf("  a:\n    strategy:\n      matrix:\n" + matrix + "    runs-on: [self-hosted, '${{ matrix.r }}']\n    steps:\n      - run: echo\n"));
    commit(r);
    const got = checkRunnerPolicy(r, { repo: "o/r", private: "true", allowlist: ALLOW });
    assert.equal(got.release, 1, name);
  }
  const top = repo();
  write(top, ".github/workflows/x.yml", "on: push\njobs:\n  a:\n    runs-on: [self-hosted, singleton-release]\n  bad: [\n");
  write(top, "sub/README.md", "x\n");
  commit(top);
  const got = checkRunnerPolicy(join(top, "sub"), { repo: "o/r", private: "true", allowlist: ALLOW, releaseRoot: top });
  assert.equal(got.release, 1);
  assert.match(got.errors.join("\n"), /x\.yml: cannot be parsed, and its text names the singleton-release runner/);
});

test("#183: a matrix value reaching a non-runner input is not a release request", () => {
  const root = repo();
  write(root, ".github/workflows/ci.yml", wf(
    "  j:\n    strategy:\n      matrix:\n        pkg: [singleton-release, other]\n    uses: acme/tools/.github/workflows/build.yml@v1\n    with:\n      prune_dir: packages/${{ matrix.pkg }}\n      labels: ${{ matrix.pkg }}\n"));
  commit(root);
  const result = checkRunnerPolicy(root, { repo: "o/r", private: "true", allowlist: ALLOW, releaseRoot: root });
  assert.equal(result.release, 0, JSON.stringify(result.errors));
});

// .github#311: an error main does not catch (here, writing --json-out into
// a missing directory) is one encoded ::error:: line.
test("an uncaught error is one encoded ::error:: line", () => {
  const root = repo();
  const out = join(root, "x\r\n::stop-commands::y%", "out.json");
  const run = spawnSync(process.execPath, [join(HERE, "check-runner-policy.mjs"), "--root", root, "--json-out", out], { encoding: "utf8" });
  assert.equal(run.status, 2, run.stderr);
  assert.deepEqual(runnerCommands(run.stdout + run.stderr), ["error"], run.stdout + run.stderr);
});
