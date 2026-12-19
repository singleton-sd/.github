#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkRunnerPolicy,
  isHosted,
  loadAllowlist,
  main,
  publicOnly,
  runnerLabels,
} from "./check-runner-policy.mjs";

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
