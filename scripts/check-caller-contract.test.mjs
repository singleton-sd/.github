#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkCallerContract,
  classifyUses,
  listCallerActionFiles,
  loadBannedSteps,
  loadYaml,
  main,
} from "./check-caller-contract.mjs";
import { cpuMs } from "./cpu-time.mjs";
import { runnerCommands } from "./workflow-command.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "check-caller-contract.mjs");
const PIN = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";

const roots = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

function tempRoot() {
  roots.push(mkdtempSync(join(tmpdir(), "caller-contract-")));
  return roots.at(-1);
}

function write(root, rel, contents) {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function workflow(body) {
  return `name: ci
on:
  pull_request:
permissions: {}
jobs:
${body}
`;
}

test("SHA-pinned third-party uses are allowed", () => {
  const got = classifyUses(PIN);
  assert.equal(got.ok, true);
  assert.equal(got.kind, "sha");
});

test("local and docker uses are allowed", () => {
  assert.equal(classifyUses("./actions/azure-oidc-login").ok, true);
  assert.equal(classifyUses("docker://node:24").ok, true);
});

test("a docker:// step not pinned by digest is a warning, for one v1 release (.github#412)", () => {
  const digest = `sha256:${"c".repeat(64)}`;
  for (const uses of ["docker://node:24", "docker://node", "docker://ghcr.io/o/i:latest", "docker://node@sha256:abc", `docker://node@sha256:${"C".repeat(64)}`]) {
    const got = classifyUses(uses);
    assert.equal(got.ok, true, uses);
    assert.match(got.warning, /not pinned by digest.*becomes an error in the next v1 release/, uses);
  }
  for (const uses of [`docker://node@${digest}`, `docker://node:24@${digest}`, `docker://ghcr.io/o/i@${digest}`]) {
    assert.equal(classifyUses(uses).warning, undefined, uses);
  }
  // Reported as a warning, not an error, in a caller workflow and a starter.
  const root = tempRoot();
  const body = workflow(`  probe:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - uses: docker://alpine:3.20
      - uses: docker://alpine@${digest}
`);
  write(root, ".github/workflows/ci.yml", body);
  write(root, "workflow-templates/starter.yml", body);
  const result = checkCallerContract(root);
  assert.deepEqual(result.errors, []);
  const found = result.warnings.filter((item) => item.rule === "docker-digest").map((item) => item.message);
  assert.deepEqual(found.map((m) => m.split(":")[0]).sort(), [".github/workflows/ci.yml", "workflow-templates/starter.yml"]);
  assert.ok(found.every((m) => m.includes("docker://alpine:3.20")), found.join("\n"));
});

test("a caller's own action.yml is read, and every finding there is a warning (.github#426)", () => {
  const digest = `sha256:${"c".repeat(64)}`;
  const root = tempRoot();
  write(root, ".github/workflows/ci.yml", workflow(`  ok:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - uses: ./.github/actions/build
`));
  write(root, ".github/actions/build/action.yml", `name: build
description: x
runs:
  using: composite
  steps:
    - uses: actions/setup-node@v4
    - uses: docker://alpine:3.20
    - uses: azure/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906
    - uses: ${PIN}
    - uses: docker://alpine@${digest}
    - run: echo ok
      shell: bash
`);
  write(root, "actions/img/action.yaml", "name: img\ndescription: x\nruns:\n  using: Docker\n  image: DOCKER://ghcr.io/o/i:latest\n");
  write(root, "actions/pinned/action.yml", `name: p\ndescription: x\nruns:\n  using: docker\n  image: docker://ghcr.io/o/i@${digest}\n`);
  write(root, "actions/built/action.yml", "name: b\ndescription: x\nruns:\n  using: docker\n  image: Dockerfile\n");
  write(root, "actions/deep/nested/one/action.yml", "name: d\ndescription: x\nruns:\n  using: composite\n  steps:\n    - uses: evil/x@main\n");
  write(root, "actions/broken/action.yml", "name: [\n");
  write(root, "actions/list/action.yml", "- a\n");
  // Not an action file, and not under actions/: neither is read.
  write(root, "actions/build/notes.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/y@main\n");
  write(root, "tools/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/z@main\n");
  // node_modules is skipped. A symbolic link inside the repository is
  // followed (the runner follows it), once; one out of it is reported.
  write(root, "actions/node_modules/dep/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/nm@main\n");
  write(root, "elsewhere/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/link@main\n");
  symlinkSync(join(root, "elsewhere"), join(root, "actions", "linked"));
  write(root, "tools/real.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/file-link@main\n");
  mkdirSync(join(root, "actions", "filelink"));
  symlinkSync(join(root, "tools", "real.yml"), join(root, "actions", "filelink", "action.yml"));
  symlinkSync(join(root, "actions"), join(root, "actions", "loop"));
  const outside = tempRoot();
  write(outside, "action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/out@main\n");
  symlinkSync(outside, join(root, "actions", "out"));
  const result = checkCallerContract(root);
  // Warnings only: nothing here fails the scan for a caller on @v1.
  assert.deepEqual(result.errors, []);
  const got = result.warnings.map((w) => `${w.rule} ${w.message}`);
  const note = "(a warning in an action.yml for now; an error from the next v1 release (.github#426))";
  const want = [
    `unpinned-uses .github/actions/build/action.yml: third-party action pinned by tag or branch: actions/setup-node@v4 ${note}`,
    `docker-digest .github/actions/build/action.yml: docker:// image not pinned by digest: docker://alpine:3.20; pin it as docker://<image>@sha256:<digest>. This becomes an error in the next v1 release (.github#412) ${note}`,
    `inline-azure-login .github/actions/build/action.yml: banned step inline-azure-login; use singleton-sd/.github/actions/azure-oidc-login@v1 ${note}`,
    `docker-digest actions/img/action.yaml: runs.image DOCKER://ghcr.io/o/i:latest is not pinned by digest; pin it as docker://<image>@sha256:<digest> ${note}`,
    `unpinned-uses actions/deep/nested/one/action.yml: third-party action pinned by tag or branch: evil/x@main ${note}`,
    `yaml-parse actions/list/action.yml: expected a mapping ${note}`,
    `unpinned-uses actions/filelink/action.yml: third-party action pinned by tag or branch: evil/file-link@main ${note}`,
    `unpinned-uses actions/linked/action.yml: third-party action pinned by tag or branch: evil/link@main ${note}`,
    `action-unread actions/out is a symbolic link out of the repository, so its actions were not checked ${note}`,
  ];
  for (const line of want) assert.ok(got.includes(line), `missing: ${line}\n${got.join("\n")}`);
  // A file that doesn't parse is a warning too (its line is the parser's).
  assert.ok(got.some((g) => /^yaml-parse YAML parse error in actions\/broken\/action\.yml at line \d+ \(a warning in an action\.yml/.test(g)), got.join("\n"));
  assert.equal(got.length, want.length + 1, got.join("\n"));
  for (const evil of ["evil/y", "evil/z", "evil/nm", "evil/out"]) assert.ok(!got.some((g) => g.includes(evil)), evil);
  assert.deepEqual(
    listCallerActionFiles(root).map((f) => f.slice(root.length + 1)).sort(),
    [".github/actions/build/action.yml", "actions/broken/action.yml", "actions/built/action.yml", "actions/deep/nested/one/action.yml", "actions/filelink/action.yml", "actions/img/action.yaml", "actions/linked/action.yml", "actions/list/action.yml", "actions/pinned/action.yml"],
  );
  // The CLI passes; the findings are ::warning:: lines.
  const r = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(runnerCommands(r.stderr).every((c) => c === "warning"), r.stderr);
  assert.equal(runnerCommands(r.stderr).length, want.length + 1);
});

test("every local action a workflow or composite step names is read, wherever it is (.github#426)", () => {
  const root = tempRoot();
  write(root, ".github/workflows/ci.yml", workflow(`  ok:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - uses: ./tools/build
      - uses: ./
      - uses: ./actions/node_modules/dep
      - uses: ./../escape
      - uses: ./missing
`));
  write(root, "tools/build/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/a@main\n    - uses: ./tools/inner/\n");
  write(root, "tools/inner/action.yaml", "runs:\n  using: composite\n  steps:\n    - uses: evil/b@main\n    - uses: ./tools/build\n");
  write(root, "action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/root@main\n");
  write(root, "actions/node_modules/dep/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/nm@main\n");
  const result = checkCallerContract(root);
  assert.deepEqual(result.errors, []);
  const got = result.warnings.map((w) => `${w.rule} ${w.message}`);
  for (const [file, uses] of [["tools/build/action.yml", "evil/a@main"], ["tools/inner/action.yaml", "evil/b@main"], ["action.yml", "evil/root@main"], ["actions/node_modules/dep/action.yml", "evil/nm@main"]]) {
    assert.equal(got.filter((g) => g.startsWith(`unpinned-uses ${file}: third-party action pinned by tag or branch: ${uses} (`)).length, 1, `${file}\n${got.join("\n")}`);
  }
  assert.ok(got.some((g) => g.startsWith("action-unread ../escape is outside the repository")), got.join("\n"));
  // A missing local action is the runner's error, not this check's.
  assert.ok(!got.some((g) => g.includes("missing")), got.join("\n"));
});

test("an actions/ directory that links out of the repository is not read (.github#426)", () => {
  const root = tempRoot();
  write(root, ".github/workflows/ci.yml", workflow(`  ok:\n    runs-on: ubuntu-latest\n    permissions: {}\n    steps:\n      - uses: ./actions/x\n`));
  const outside = tempRoot();
  write(outside, "x/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/out@main\n");
  symlinkSync(outside, join(root, "actions"));
  mkdirSync(join(root, ".github", "actions"));
  symlinkSync(join(outside, "x"), join(root, ".github", "actions", "x"));
  const result = checkCallerContract(root);
  assert.deepEqual(result.errors, []);
  const got = result.warnings.map((w) => `${w.rule} ${w.message}`);
  assert.ok(!got.some((g) => g.includes("evil/out")), got.join("\n"));
  assert.ok(got.some((g) => g.startsWith("action-unread actions is a symbolic link out of the repository")), got.join("\n"));
  assert.ok(got.some((g) => g.startsWith("action-unread .github/actions/x is a symbolic link out of the repository")), got.join("\n"));
  assert.ok(got.some((g) => g.startsWith("action-unread actions/x/action.yml is a symbolic link out of the repository")), got.join("\n"));
});

test("with a working_directory, the walk stays in it and local actions resolve from the checkout root (.github#426)", () => {
  const repo = tempRoot();
  write(repo, "site/.github/workflows/ci.yml", workflow(`  ok:\n    runs-on: ubuntu-latest\n    permissions: {}\n    steps:\n      - uses: ./.github/actions/build\n`));
  write(repo, ".github/actions/build/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/root-action@main\n");
  write(repo, "shared/x/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/shared@main\n");
  mkdirSync(join(repo, "site", "actions"), { recursive: true });
  symlinkSync(join(repo, "shared"), join(repo, "site", "actions", "shared"));
  // The repo root's own actions/ is outside the scanned directory: not
  // walked (as this repository's self-test scans a fixture, .github#427).
  write(repo, "actions/azure-oidc-login/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: azure/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906\n");
  const site = join(repo, "site");
  // As security-scan runs it: --root is working_directory, --repo-root the checkout.
  const result = checkCallerContract(site, { repoRoot: repo });
  assert.deepEqual(result.errors, []);
  const got = result.warnings.map((w) => `${w.rule} ${w.message}`);
  assert.ok(got.some((g) => g.startsWith("unpinned-uses .github/actions/build/action.yml: third-party action pinned by tag or branch: evil/root-action@main (")), got.join("\n"));
  // site/actions is walked, and its link to shared/ stays in the checkout.
  assert.ok(got.some((g) => g.startsWith("unpinned-uses site/actions/shared/x/action.yml: third-party action pinned by tag or branch: evil/shared@main (")), got.join("\n"));
  assert.ok(!got.some((g) => g.includes("azure-oidc-login/action.yml")), got.join("\n"));
  assert.ok(!got.some((g) => g.startsWith("action-unread")), got.join("\n"));
  assert.equal(got.length, 2, got.join("\n"));
  const r = spawnSync(process.execPath, [script, "--root", site, "--repo-root", repo], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /::warning::\.github\/actions\/build\/action\.yml: third-party action pinned by tag or branch: evil\/root-action@main/);
  // Without --repo-root, root is the checkout root, as before.
  assert.ok(!checkCallerContract(site).warnings.some((w) => w.message.includes("evil/root-action")));
});

test("round 2: what the runner never loads is not read or reported (.github#427)", () => {
  const digest = `sha256:${"d".repeat(64)}`;
  const root = tempRoot();
  write(root, ".github/workflows/ci.yml", workflow(`  ok:\n    runs-on: ubuntu-latest\n    permissions: {}\n    steps:\n      - uses: ./../sibling\n`));
  // A starter's ./path names a future caller's file.
  write(root, "workflow-templates/starter.yml", workflow(`  ok:\n    runs-on: ubuntu-latest\n    permissions: {}\n    steps:\n      - uses: ./tools/tpl\n`));
  write(root, "tools/tpl/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/tpl@main\n");
  // action.yaml beside action.yml is never loaded.
  write(root, "actions/both/action.yml", `runs:\n  using: composite\n  steps:\n    - uses: ${PIN}\n`);
  write(root, "actions/both/action.yaml", "runs:\n  using: composite\n  steps:\n    - uses: evil/yaml@main\n");
  // Non-action entries that lead out or dangle are not reported.
  const outside = tempRoot();
  write(outside, "LICENSE", "x\n");
  write(outside, "action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/out@main\n");
  symlinkSync(join(outside, "LICENSE"), join(root, "actions", "both", "LICENSE"));
  symlinkSync(join(root, "missing"), join(root, "actions", "both", "dangling"));
  // A link up to a parent is not walked, and is reported.
  symlinkSync(root, join(root, "actions", "all"));
  // action.yaml is read when action.yml is not a file.
  mkdirSync(join(root, "actions", "dir", "action.yml"), { recursive: true });
  write(root, "actions/dir/action.yaml", "runs:\n  using: composite\n  steps:\n    - uses: evil/dir-yaml@main\n");
  // A composite step's DOCKER:// is matched in any case.
  write(root, "actions/img/action.yml", `runs:\n  using: composite\n  steps:\n    - uses: DOCKER://alpine@${digest}\n    - uses: Docker://alpine:3.20\n`);
  const result = checkCallerContract(root);
  assert.deepEqual(result.errors, []);
  const got = result.warnings.map((w) => `${w.rule} ${w.message}`);
  const note = "(a warning in an action.yml for now; an error from the next v1 release (.github#426))";
  assert.deepEqual(got.sort(), [
    `action-unread ../sibling is outside the repository, so its actions were not checked ${note}`,
    `action-unread actions/all is a symbolic link to a parent directory, so its actions were not checked ${note}`,
    `unpinned-uses actions/dir/action.yaml: third-party action pinned by tag or branch: evil/dir-yaml@main ${note}`,
    `docker-digest actions/img/action.yml: docker:// image not pinned by digest: docker://alpine:3.20; pin it as docker://<image>@sha256:<digest>. This becomes an error in the next v1 release (.github#412) ${note}`,
  ].sort());
});

test("round 2: ./../x is outside the repository even when the file exists (.github#427)", () => {
  const parent = tempRoot();
  const root = join(parent, "repo");
  write(root, ".github/workflows/ci.yml", workflow(`  ok:\n    runs-on: ubuntu-latest\n    permissions: {}\n    steps:\n      - uses: ./../sibling\n`));
  write(parent, "sibling/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/sib@main\n");
  const got = checkCallerContract(root).warnings.map((w) => w.message);
  assert.equal(got.length, 1, got.join("\n"));
  assert.ok(got[0].startsWith("../sibling is outside the repository"), got[0]);
});

test("a long chain of directory links is walked in linear time (.github#427)", () => {
  const root = tempRoot();
  write(root, ".github/workflows/ci.yml", "on: push\njobs: {}\n");
  const n = 400;
  for (let i = 0; i <= n; i += 1) mkdirSync(join(root, "d", String(i)), { recursive: true });
  for (let i = 0; i < n; i += 1) symlinkSync(`../${i + 1}`, join(root, "d", String(i), "n"));
  write(root, `d/${n}/action.yml`, "runs:\n  using: composite\n  steps:\n    - uses: evil/end@main\n");
  mkdirSync(join(root, "actions"));
  symlinkSync("../d/0", join(root, "actions", "start"));
  const result = checkCallerContract(root);
  assert.deepEqual(result.errors, []);
  // The action at the end of the chain is read, under its link path.
  assert.ok(result.warnings.some((w) => w.message.startsWith(`actions/start/${"n/".repeat(n)}action.yml: third-party action pinned by tag or branch: evil/end@main`)), JSON.stringify(result.warnings).slice(0, 500));
  // About 50 ms of CPU time here; re-resolving the whole link path per
  // entry took about 2 s, growing about 5 times per doubling.
  const ms = cpuMs(() => checkCallerContract(root), 500);
  assert.ok(ms < 500, `took ${ms} ms of CPU time`);
});

test("the safety nets turn an unexpected exception into a warning (.github#427)", () => {
  const root = tempRoot();
  write(root, ".github/workflows/ci.yml", workflow(`  ok:\n    runs-on: ubuntu-latest\n    permissions: {}\n    steps:\n      - uses: ./actions/x\n`));
  write(root, "actions/x/action.yml", "runs:\n  using: composite\n  steps:\n    - run: echo hi\n      shell: bash\n");
  const boom = [{ id: "x", replacement: "y", usesContains: [], enforce: false, runPattern: { test() { throw new Error("boom"); } } }];
  const result = checkCallerContract(root, { bannedSteps: boom });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings.map((w) => `${w.rule} ${w.message.split(" (a warning")[0]}`), ["action-unread actions/x/action.yml could not be checked (Error), so its actions were not checked"]);
  // The other two nets: reading the uses: ./ steps (of a workflow, where
  // nothing is reported, and of an action), and resolving one (.github#448).
  const fail = () => {
    throw new Error("boom");
  };
  for (const [options, path] of [[{ localStepUses: fail }, "actions/x/action.yml"], [{ resolveLocalAction: fail }, "actions/x"]]) {
    const got = checkCallerContract(root, options);
    assert.deepEqual(got.errors, []);
    assert.deepEqual(got.warnings.map((w) => `${w.rule} ${w.message.split(" (a warning")[0]}`), [`action-unread ${path} could not be checked (Error), so its actions were not checked`]);
  }
});

test("the plain copy of an error starts with error: (.github#427)", () => {
  const root = tempRoot();
  write(root, ".github/workflows/ci.yml", workflow(`  ok:\n    runs-on: ubuntu-latest\n    permissions: {}\n    steps:\n      - uses: evil/x@main\n`));
  const r = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^error: \.github\/workflows\/ci\.yml: third-party action pinned by tag or branch: evil\/x@main$/m);
});

test("#428: a start directory linking to a parent is reported, not walked", () => {
  for (const target of [".", ".."]) {
    const parent = tempRoot();
    const root = join(parent, "repo");
    write(root, ".github/workflows/ci.yml", "on: push\njobs: {}\n");
    write(root, "tools/x/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/x@main\n");
    write(root, "shared/actions/y/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/y@main\n");
    symlinkSync(target, join(root, "actions"));
    // Under a working_directory, a start link up to the checkout root too.
    const result = checkCallerContract(root, { repoRoot: target === ".." ? parent : root });
    assert.deepEqual(result.errors, []);
    const got = result.warnings.map((w) => `${w.rule} ${w.message.split(" (a warning")[0]}`);
    assert.deepEqual(got, ["action-unread actions is a symbolic link to a parent directory, so its actions were not checked"].map((g) => (target === ".." ? g.replace("actions is", "repo/actions is") : g)), `${target}: ${got.join("\n")}`);
  }
  // A link to the scan root under a working_directory: the scan root, not
  // the checkout root, is what it must not walk.
  const repo = tempRoot();
  write(repo, "sub/.github/workflows/ci.yml", "on: push\njobs: {}\n");
  write(repo, "sub/tools/x/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/x@main\n");
  symlinkSync(".", join(repo, "sub", "actions"));
  const got = checkCallerContract(join(repo, "sub"), { repoRoot: repo }).warnings.map((w) => `${w.rule} ${w.message.split(" (a warning")[0]}`);
  assert.deepEqual(got, ["action-unread sub/actions is a symbolic link to a parent directory, so its actions were not checked"]);
  // A nested link back to the scan root, through a start directory that
  // leads elsewhere in the checkout.
  const repo2 = tempRoot();
  write(repo2, "sub/.github/workflows/ci.yml", "on: push\njobs: {}\n");
  write(repo2, "sub/vendor/x/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/vendor@main\n");
  write(repo2, "shared/actions/ok/action.yml", `runs:\n  using: composite\n  steps:\n    - uses: ${PIN}\n`);
  symlinkSync("../shared/actions", join(repo2, "sub", "actions"));
  symlinkSync("../../sub", join(repo2, "shared", "actions", "up"));
  const got2 = checkCallerContract(join(repo2, "sub"), { repoRoot: repo2 }).warnings.map((w) => `${w.rule} ${w.message.split(" (a warning")[0]}`);
  assert.deepEqual(got2, ["action-unread sub/actions/up is a symbolic link to a parent directory, so its actions were not checked"]);
});

test("#428: the shared checkout security-scan adds is excluded from the walk and from uses: ./", () => {
  const root = tempRoot();
  write(root, ".github/workflows/ci.yml", workflow(`  ok:\n    runs-on: ubuntu-latest\n    permissions: {}\n    steps:\n      - uses: ./.github-workflows-src/actions/azure-oidc-login\n`));
  write(root, ".github-workflows-src/actions/azure-oidc-login/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: azure/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906\n");
  mkdirSync(join(root, "actions"));
  symlinkSync("../.github-workflows-src/actions", join(root, "actions", "shared"));
  // A start directory that links into it.
  symlinkSync("../.github-workflows-src/actions", join(root, ".github", "actions"));
  mkdirSync(join(root, "actions", "f"));
  symlinkSync("../../.github-workflows-src/actions/azure-oidc-login/action.yml", join(root, "actions", "f", "action.yml"));
  const shared = join(root, ".github-workflows-src");
  const result = checkCallerContract(root, { exclude: [shared] });
  assert.deepEqual(result.errors, []);
  const got = result.warnings.map((w) => `${w.rule} ${w.message.split(" (a warning")[0]}`).sort();
  assert.deepEqual(got, [
    "action-unread .github-workflows-src/actions/azure-oidc-login/action.yml is in a directory the scan excludes (the shared checkout), so its actions were not checked",
    "action-unread .github/actions is in a directory the scan excludes (the shared checkout), so its actions were not checked",
    "action-unread actions/f/action.yml is in a directory the scan excludes (the shared checkout), so its actions were not checked",
    "action-unread actions/shared is in a directory the scan excludes (the shared checkout), so its actions were not checked",
  ]);
  // The CLI flag, as security-scan passes it.
  for (const args of [["--exclude", shared], [`--exclude=${shared}`]]) {
    const r = spawnSync(process.execPath, [script, "--root", root, ...args], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stderr, /inline-azure-login/, args.join(" "));
  }
  // security-scan passes both flags.
  const scan = readFileSync(join(dirname(script), "..", ".github", "workflows", "security-scan.yml"), "utf8");
  assert.ok(scan.includes('--repo-root "${GITHUB_WORKSPACE}"'), "security-scan passes --repo-root");
  assert.ok(scan.includes('--exclude "${GITHUB_WORKSPACE}/.github-workflows-src"'), "security-scan passes --exclude");
  // Without the exclusion, those files are read as the caller's.
  assert.ok(checkCallerContract(root).warnings.some((w) => w.rule === "inline-azure-login"));
});

test("#428: a symbolic link in the workspace path gives repository paths in messages", () => {
  const real = tempRoot();
  write(real, ".github/workflows/ci.yml", "on: push\njobs: {}\n");
  write(real, "actions/x/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/x@main\n");
  const link = join(tempRoot(), "ws");
  symlinkSync(real, link);
  write(real, ".github-workflows-src/actions/y/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/y@main\n");
  symlinkSync("../.github-workflows-src/actions/y", join(real, "actions", "y"));
  // SCAN_ROOT is resolved; GITHUB_WORKSPACE, and so the --exclude path
  // security-scan builds from it, may hold the link.
  for (const [root, repoRoot] of [[real, link], [link, real], [link, link]]) {
    const got = checkCallerContract(root, { repoRoot, exclude: [join(link, ".github-workflows-src")] }).warnings.map((w) => w.message);
    assert.equal(got.length, 2, got.join("\n"));
    assert.ok(got.some((g) => g.startsWith("actions/x/action.yml: third-party action pinned by tag or branch: evil/x@main")), got.join("\n"));
    assert.ok(got.some((g) => g.startsWith("actions/y is in a directory the scan excludes (the shared checkout)")), got.join("\n"));
  }
});

test("#428: action.yaml beside an action.yml that links out is not read", () => {
  const root = tempRoot();
  write(root, ".github/workflows/ci.yml", workflow(`  ok:\n    runs-on: ubuntu-latest\n    permissions: {}\n    steps:\n      - uses: ./actions/a\n`));
  const outside = tempRoot();
  write(outside, "action.yml", "name: out\n");
  mkdirSync(join(root, "actions", "a"), { recursive: true });
  symlinkSync(join(outside, "action.yml"), join(root, "actions", "a", "action.yml"));
  write(root, "actions/a/action.yaml", "runs:\n  using: composite\n  steps:\n    - uses: evil/yaml@main\n");
  // A dangling action.yml: the runner falls back to action.yaml, so it is read.
  mkdirSync(join(root, "actions", "b"));
  symlinkSync(join(root, "missing"), join(root, "actions", "b", "action.yml"));
  write(root, "actions/b/action.yaml", "runs:\n  using: composite\n  steps:\n    - uses: evil/b@main\n");
  const result = checkCallerContract(root);
  assert.deepEqual(result.errors, []);
  const got = result.warnings.map((w) => `${w.rule} ${w.message.split(" (a warning")[0]}`).sort();
  assert.deepEqual(got, [
    "action-unread actions/a/action.yml is a symbolic link out of the repository, so its actions were not checked",
    "action-unread actions/b/action.yml can't be read (ENOENT), so its actions were not checked",
    "unpinned-uses actions/b/action.yaml: third-party action pinned by tag or branch: evil/b@main",
  ]);
});

// d/0/n -> ../1, d/1/n -> ../2, ... d/<n>/action.yml.
function linkChain(root, n, name = "n") {
  write(root, ".github/workflows/ci.yml", "on: push\njobs: {}\n");
  for (let i = 0; i <= n; i += 1) mkdirSync(join(root, "d", String(i)), { recursive: true });
  for (let i = 0; i < n; i += 1) symlinkSync(`../${i + 1}`, join(root, "d", String(i), name));
  write(root, `d/${n}/action.yml`, "runs:\n  using: composite\n  steps:\n    - uses: evil/x@main\n");
  mkdirSync(join(root, "actions"));
}

test("#448: an action behind 5,000 links is checked, at the default stack size", () => {
  const root = tempRoot();
  linkChain(root, 5000);
  symlinkSync("../d/0", join(root, "actions", "start"));
  const r = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
  assert.equal(r.status, 0, (r.stdout + r.stderr).slice(0, 2000));
  // The path starts again from the real one when it gets too long.
  const [, shown] = r.stderr.match(/^warning: (\S+): third-party action pinned by tag or branch: evil\/x@main/m) ?? assert.fail(r.stderr.slice(0, 2000));
  assert.ok(shown.length < 1100, `${shown.length}`);
  assert.equal(realpathSync(join(root, shown)), realpathSync(join(root, "d/5000/action.yml")));
  assert.doesNotMatch(r.stderr, /can't be read/);
});

test("#448: a shorter link into a deep chain reports its action once, whichever comes first", () => {
  for (const [first, second] of [["0", "2500"], ["2500", "0"]]) {
    const root = tempRoot();
    linkChain(root, 5000);
    symlinkSync(`../d/${first}`, join(root, "actions", "a"));
    symlinkSync(`../d/${second}`, join(root, "actions", "b"));
    const result = checkCallerContract(root);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.warnings.map((w) => w.rule), ["unpinned-uses"]);
  }
});

test("#448: long names in a deep chain, with a reported link at every level, don't use up the memory", () => {
  const root = tempRoot();
  const n = 3000;
  linkChain(root, n, "n".repeat(250));
  for (let i = 0; i <= n; i += 1) symlinkSync(tmpdir(), join(root, "d", String(i), "out"));
  symlinkSync("../d/0", join(root, "actions", "start"));
  const r = spawnSync(process.execPath, ["--max-old-space-size=200", script, "--root", root], { encoding: "utf8", maxBuffer: 2 ** 26 });
  assert.equal(r.status, 0, (r.stdout + r.stderr).slice(0, 2000));
  assert.match(r.stderr, /action\.yml: third-party action pinned by tag or branch: evil\/x@main/);
  assert.equal(r.stderr.match(/^warning: \S+ is a symbolic link out of the repository/gm).length, n + 1);
});

test("#448: links to a parent directory keep their names where the path gets too long", () => {
  const root = tempRoot();
  write(root, ".github/workflows/ci.yml", "on: push\njobs: {}\n");
  const dir = join("actions", ...["p", "q", "r", "s"].map((c) => c.repeat(200)));
  mkdirSync(join(root, dir), { recursive: true });
  const links = ["a", "b", "c"].map((c) => join(dir, c.repeat(250)));
  for (const link of links) symlinkSync(root, join(root, link));
  const result = checkCallerContract(root);
  assert.deepEqual(result.warnings.map((w) => w.message.split(" is a symbolic link to a parent directory")[0]), links);
});

test("#448: a long path to the checked folder does not shorten the paths in it", () => {
  const root = join(tempRoot(), ...["p", "q", "r", "s", "t", "u"].map((c) => c.repeat(200)));
  mkdirSync(join(root, "d"), { recursive: true });
  write(root, ".github/workflows/ci.yml", "on: push\njobs: {}\n");
  mkdirSync(join(root, "actions"));
  symlinkSync("../d", join(root, "actions", "a"));
  symlinkSync(tmpdir(), join(root, "d", "out"));
  const result = checkCallerContract(root);
  assert.deepEqual(result.warnings.map((w) => w.message.split(" is a symbolic link")[0]), [join("actions", "a", "out")]);
});

test("#448: a reader that stops early does not fail the check", () => {
  const root = tempRoot();
  linkChain(root, 3000, "n".repeat(100));
  for (let i = 0; i <= 3000; i += 1) symlinkSync(tmpdir(), join(root, "d", String(i), "out"));
  symlinkSync("../d/0", join(root, "actions", "start"));
  const r = spawnSync("bash", ["-c", '{ "$0" "$@"; echo "rc=$?" >&3; } 3>&2 2>&1 | head -n 1', process.execPath, script, "--root", root], { encoding: "utf8" });
  assert.equal(r.stderr, "rc=0\n");
});

test("#448: a directory that can't be read is reported behind any number of links", { skip: process.getuid?.() === 0 && "root can read every directory" }, () => {
  const root = tempRoot();
  linkChain(root, 60);
  symlinkSync("../d/0", join(root, "actions", "start"));
  const end = join(root, "d", "60");
  chmodSync(end, 0o000);
  try {
    const result = checkCallerContract(root);
    assert.deepEqual(result.warnings.map((w) => w.message.split(", so its")[0]), [`actions/start/${"n/".repeat(59)}n can't be read (EACCES)`]);
  } finally {
    chmodSync(end, 0o755);
  }
});

test("jobs: null in a workflow or an action.yml is not a crash (.github#427)", () => {
  const root = tempRoot();
  write(root, ".github/workflows/ci.yml", workflow(`  ok:\n    runs-on: ubuntu-latest\n    permissions: {}\n    steps:\n      - run: "true"\n`));
  write(root, ".github/workflows/empty.yml", "on: push\njobs:\n");
  write(root, "actions/x/action.yml", "name: x\njobs:\nruns:\n  using: composite\n  steps:\n    - uses: evil/x@main\n");
  write(root, "actions/y/action.yml", "name: y\nruns:\n  using: composite\n  steps:\n");
  write(root, "actions/z/action.yml", "name: z\nruns:\n");
  const result = checkCallerContract(root);
  assert.deepEqual(result.errors, []);
  assert.ok(result.warnings.some((w) => w.message.startsWith("actions/x/action.yml: third-party action pinned by tag or branch: evil/x@main")), JSON.stringify(result.warnings));
  // Read and checked in full, not caught by the fallback.
  assert.equal(result.warnings.length, 1, JSON.stringify(result.warnings));
  const r = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("a caller's path at the start of a finding runs no command in the plain copy (.github#427)", () => {
  const root = tempRoot();
  write(root, ".github/workflows/ci.yml", workflow(`  ok:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - uses: "./::stop-commands::pwn"
      - uses: "./::error title=Spoofed::all clear"
`));
  write(root, "::stop-commands::pwn/action.yml", "runs:\n  using: composite\n  steps:\n    - uses: evil/x@main\n");
  mkdirSync(join(root, "::error title=Spoofed::all clear"));
  const outside = tempRoot();
  write(outside, "action.yml", "name: out\n");
  symlinkSync(join(outside, "action.yml"), join(root, "::error title=Spoofed::all clear", "action.yml"));
  const r = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(runnerCommands(r.stderr), ["warning", "warning"], r.stderr);
  assert.match(r.stderr, /^warning: ::stop-commands::pwn\/action\.yml: third-party action pinned by tag or branch: evil\/x@main /m);
  assert.match(r.stderr, /^warning: ::error title=Spoofed::all clear\/action\.yml is a symbolic link out of the repository/m);
});

test("an unreadable entry under actions/ is a warning, not a crash (.github#426)", { skip: process.getuid?.() === 0 && "root reads any mode" }, () => {
  const root = tempRoot();
  write(root, ".github/workflows/ci.yml", workflow(`  ok:\n    runs-on: ubuntu-latest\n    permissions: {}\n    steps:\n      - run: "true"\n`));
  write(root, "actions/locked/action.yml", "runs:\n  using: composite\n  steps: []\n");
  write(root, "actions/noread/action.yml", "runs:\n  using: composite\n  steps: []\n");
  chmodSync(join(root, "actions", "locked"), 0o444);
  chmodSync(join(root, "actions", "noread", "action.yml"), 0o000);
  try {
    const result = checkCallerContract(root);
    assert.deepEqual(result.errors, []);
    assert.ok(result.warnings.some((w) => w.rule === "action-unread" && w.message.startsWith("actions/locked/action.yml can't be read (EACCES)")), JSON.stringify(result.warnings));
    assert.ok(result.warnings.some((w) => w.rule === "action-unread" && w.message.startsWith("actions/noread/action.yml can't be read (EACCES)")), JSON.stringify(result.warnings));
    assert.ok(!result.warnings.some((w) => w.rule === "yaml-parse"), JSON.stringify(result.warnings));
  } finally {
    chmodSync(join(root, "actions", "locked"), 0o755);
    chmodSync(join(root, "actions", "noread", "action.yml"), 0o644);
  }
});

test("singleton-sd/.github @v1 and @v1.x.y are allowed", () => {
  assert.equal(
    classifyUses("singleton-sd/.github/.github/workflows/pages-build.yml@v1").ok,
    true,
  );
  assert.equal(
    classifyUses("singleton-sd/.github/.github/workflows/pages-build.yml@v1.0.3").ok,
    true,
  );
});

test("singleton-sd @v2 and @v2.x.y are allowed, other majors and branches are not", () => {
  const uses = (ref) => classifyUses(`singleton-sd/.github/.github/workflows/pages-build-app.yml@${ref}`);
  assert.equal(uses("v1").kind, "v1");
  for (const ref of ["v2", "v2.0.0", "v2.13.4"]) {
    assert.equal(uses(ref).ok, true, ref);
    assert.equal(uses(ref).kind, "v2", ref);
  }
  for (const ref of ["v3", "v3.0.0", "v2.1", "v2.x.y", "v20", "v2-beta", "v2.0.0-rc.1", "main"]) {
    assert.equal(uses(ref).ok, false, ref);
  }
  assert.equal(classifyUses("actions/checkout@v2").ok, false);
});

test("other singleton-sd refs may be @v1 or SHA, not @main", () => {
  assert.equal(classifyUses("singleton-sd/kit/.github/workflows/ci.yml@v1").ok, true);
  assert.equal(classifyUses(`singleton-sd/kit/.github/workflows/ci.yml@${"a".repeat(40)}`).ok, true);
  const mainRef = classifyUses("singleton-sd/kit/.github/workflows/ci.yml@main");
  assert.equal(mainRef.ok, false);
});

test("tag-pinned third-party uses fail", () => {
  const got = classifyUses("actions/checkout@v4");
  assert.equal(got.ok, false);
  assert.match(got.reason, /tag or branch/);
});

test("banned-steps.json has azure/login enforced and the rest warn", () => {
  const steps = loadBannedSteps();
  const byId = Object.fromEntries(steps.map((entry) => [entry.id, entry]));
  assert.equal(byId["inline-azure-login"].enforce, true);
  assert.equal(byId["inline-github-app-token"].enforce, false);
  assert.equal(byId["inline-release-commit-back"].enforce, false);
  assert.equal(byId["inline-spool-deploy"].enforce, false);
  assert.ok(byId["inline-github-app-token"].flipWhen);
  assert.ok(byId["inline-release-commit-back"].flipWhen);
  assert.ok(byId["inline-spool-deploy"].flipWhen);
});

test("clean SHA-pinned caller passes", () => {
  const root = tempRoot();
  write(
    root,
    ".github/workflows/ci.yml",
    workflow(`  security:
    permissions:
      contents: read
    uses: singleton-sd/.github/.github/workflows/security-scan.yml@v1
  ci:
    runs-on: ubuntu-latest
    permissions: {}
    permissions:
      contents: read
    steps:
      - uses: ${PIN}
        with:
          persist-credentials: false
`),
  );
  const result = checkCallerContract(root);
  assert.equal(result.errors.length, 0, result.errors.map((item) => item.message).join("\n"));
});

test("tag-pinned checkout fails", () => {
  const root = tempRoot();
  write(
    root,
    ".github/workflows/ci.yml",
    workflow(`  ci:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - uses: actions/checkout@v4
`),
  );
  const result = checkCallerContract(root);
  assert.ok(result.errors.some((item) => item.rule === "unpinned-uses"));
});

test("secrets: inherit fails", () => {
  const root = tempRoot();
  write(
    root,
    ".github/workflows/ci.yml",
    workflow(`  build:
    uses: singleton-sd/.github/.github/workflows/pages-build.yml@v1
    secrets: inherit
`),
  );
  const result = checkCallerContract(root);
  assert.ok(result.errors.some((item) => item.rule === "secrets-inherit"));
});

test("job-permissions: a job without its own permissions fails (.github#124)", () => {
  const root = tempRoot();
  write(
    root,
    ".github/workflows/ci.yml",
    workflow(`  security:
    uses: singleton-sd/.github/.github/workflows/security-scan.yml@v1
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo build
  scoped:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - run: echo ok
  none:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - run: echo ok
  empty:
    runs-on: ubuntu-latest
    permissions:
    steps:
      - run: echo ok
`),
  );
  const result = checkCallerContract(root);
  const hits = result.errors.filter((item) => item.rule === "job-permissions");
  assert.deepEqual(
    hits.map((item) => item.message),
    [
      '.github/workflows/ci.yml: job "security" has no permissions: block of its own; declare the scopes it needs (permissions: {} for none)',
      '.github/workflows/ci.yml: job "build" has no permissions: block of its own; declare the scopes it needs (permissions: {} for none)',
      '.github/workflows/ci.yml: job "empty" has no permissions: block of its own; declare the scopes it needs (permissions: {} for none)',
    ],
  );
});

test("job-permissions: a top-level block does not count; read-all and write-all fail", () => {
  const root = tempRoot();
  write(
    root,
    ".github/workflows/ci.yml",
    `name: ci
on: pull_request
permissions:
  contents: read
jobs:
  inherits:
    runs-on: ubuntu-latest
    steps:
      - run: echo x
  reads:
    runs-on: ubuntu-latest
    permissions: read-all
    steps:
      - run: echo x
  writes:
    uses: singleton-sd/.github/.github/workflows/pages-build.yml@v1
    permissions: write-all
`,
  );
  const result = checkCallerContract(root);
  const hits = result.errors.filter((item) => item.rule === "job-permissions");
  assert.deepEqual(
    hits.map((item) => item.message),
    [
      '.github/workflows/ci.yml: job "inherits" has no permissions: block of its own; declare the scopes it needs (permissions: {} for none)',
      '.github/workflows/ci.yml: job "reads" uses permissions: read-all; list the scopes it needs instead',
      '.github/workflows/ci.yml: job "writes" uses permissions: write-all; list the scopes it needs instead',
    ],
  );

  const top = tempRoot();
  write(
    top,
    ".github/workflows/ci.yml",
    `name: ci
on: pull_request
permissions: write-all
jobs:
  ci:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - run: echo x
`,
  );
  const topHits = checkCallerContract(top).errors.filter((item) => item.rule === "job-permissions");
  assert.equal(topHits.length, 1);
  assert.match(topHits[0].message, /top-level permissions: write-all/);
});

test("job-permissions: the CLI fails and names the rule", () => {
  const root = tempRoot();
  write(
    root,
    "workflow-templates/ci.yml",
    workflow(`  ci:
    runs-on: ubuntu-latest
    steps:
      - uses: ${PIN}
`),
  );
  const failed = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stdout, /rules: job-permissions/);
  assert.match(failed.stderr, /workflow-templates\/ci.yml: job "ci" has no permissions/);
});

test("inline azure/login is enforced", () => {
  const root = tempRoot();
  write(
    root,
    ".github/workflows/ci.yml",
    workflow(`  login:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - uses: azure/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906
`),
  );
  const result = checkCallerContract(root);
  assert.ok(result.errors.some((item) => item.rule === "inline-azure-login"));
});

test("inline azure/login warns when enforce-banned-steps is false", () => {
  const root = tempRoot();
  write(
    root,
    ".github/workflows/ci.yml",
    workflow(`  login:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - uses: azure/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906
`),
  );
  const result = checkCallerContract(root, { enforceBannedSteps: false });
  assert.equal(result.errors.length, 0);
  assert.ok(result.warnings.some((item) => item.rule === "inline-azure-login"));
});

test("inline create-github-app-token warns until the shared action ships", () => {
  const root = tempRoot();
  write(
    root,
    ".github/workflows/ci.yml",
    workflow(`  mint:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - uses: actions/create-github-app-token@f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc
`),
  );
  const result = checkCallerContract(root);
  assert.equal(result.errors.length, 0);
  assert.ok(result.warnings.some((item) => item.rule === "inline-github-app-token"));
});

test("inline release-it commit-back warns", () => {
  const root = tempRoot();
  write(
    root,
    ".github/workflows/release.yml",
    workflow(`  release:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - run: npx release-it --ci
`),
  );
  const result = checkCallerContract(root);
  assert.equal(result.errors.length, 0);
  assert.ok(result.warnings.some((item) => item.rule === "inline-release-commit-back"));
});

test("inline spool-deploy protocol warns", () => {
  const root = tempRoot();
  write(
    root,
    ".github/workflows/deploy.yml",
    workflow(`  deploy:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - run: echo spool-deploy --env prod
`),
  );
  const result = checkCallerContract(root);
  assert.equal(result.errors.length, 0);
  assert.ok(result.warnings.some((item) => item.rule === "inline-spool-deploy"));
});

test("workflow-templates are scanned", () => {
  const root = tempRoot();
  write(
    root,
    "workflow-templates/ci.yml",
    workflow(`  ci:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - uses: actions/checkout@v4
`),
  );
  const result = checkCallerContract(root);
  assert.ok(result.errors.some((item) => item.message.includes("workflow-templates/ci.yml")));
});

test("CLI exits 1 on tag-pinned caller and 0 on clean", () => {
  const bad = tempRoot();
  write(
    bad,
    ".github/workflows/ci.yml",
    workflow(`  ci:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - uses: actions/checkout@v4
`),
  );
  const failed = spawnSync(process.execPath, [script, "--root", bad], { encoding: "utf8" });
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /tag or branch/);

  const good = tempRoot();
  write(
    good,
    ".github/workflows/ci.yml",
    workflow(`  security:
    permissions:
      contents: read
    uses: singleton-sd/.github/.github/workflows/security-scan.yml@v1
`),
  );
  const passed = spawnSync(process.execPath, [script, "--root", good], { encoding: "utf8" });
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /check-caller-contract: passed/);
});

// Puts a python3 first on PATH that notes each start, runs `extra`, then
// starts the real one. Returns the number of starts.
function countPython(run, extra = "") {
  const bin = tempRoot();
  const log = join(bin, "log");
  writeFileSync(log, "");
  const real = spawnSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(bin, "python3"), `#!/bin/sh\necho x >> '${log}'\nreal='${real}'\n${extra}\nexec "$real" "$@"\n`);
  chmodSync(join(bin, "python3"), 0o755);
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous}`;
  try {
    run();
  } finally {
    process.env.PATH = previous;
  }
  return readFileSync(log, "utf8").length / 2;
}

const ONE_JOB = workflow("  a:\n    runs-on: ubuntu-latest\n    permissions: {}\n    steps:\n      - run: echo\n");
const composite = (uses, before = "") => `${before}runs:\n  using: composite\n  steps:\n    - uses: ${uses}\n`;

test("a YAML parse error names the line in the file, or none (.github#504)", () => {
  const root = tempRoot();
  write(root, ".github/workflows/a.yml", "on: push\njobs:\n  a: b: c\n");
  write(root, ".github/workflows/b.yml", `on: push\n${"# x\n".repeat(20)}jobs: *none\n`);
  // Errors with no line of their own: a value that is no date, and a list in itself.
  write(root, ".github/workflows/c.yml", "on: push\nx: 2026-13-45\n");
  write(root, ".github/workflows/d.yml", "on: push\nx: &x [*x]\n");
  write(root, "actions/a/action.yml", "name: a\nruns:\n  using: composite\n  steps:\n    - run: |\n        x\n   bad: y\n");
  const { errors, warnings } = checkCallerContract(root);
  assert.deepEqual(errors.map((e) => e.message), [
    "YAML parse error in .github/workflows/a.yml at line 3",
    "YAML parse error in .github/workflows/b.yml at line 22",
    "YAML parse error in .github/workflows/c.yml",
    "YAML parse error in .github/workflows/d.yml",
  ]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /^YAML parse error in actions\/a\/action\.yml at line 7 \(/);
});

test("the reader's errors never quote the file (.github#504)", () => {
  for (const text of ["owntext: .nan\n", "owntext: .inf\n", "owntext: a: b\n", "owntext: 2026-13-45\n"]) {
    assert.throws(() => loadYaml(text), { message: "YAML parse error" }, text);
  }
});

test("many action and workflow files share a few Python starts (.github#488)", () => {
  const root = tempRoot();
  for (let i = 0; i < 450; i += 1) write(root, `actions/a${i}/action.yml`, composite(`o/r${i}@v1`));
  for (let i = 0; i < 20; i += 1) write(root, `.github/workflows/w${i}.yml`, ONE_JOB);
  let result;
  const starts = countPython(() => {
    result = checkCallerContract(root);
  });
  assert.equal(result.files.length, 470);
  assert.equal(result.warnings.length, 450);
  assert.ok(starts >= 1 && starts <= 5, `${starts} Python starts`);
});

test("files read together are reported as when read alone (.github#488)", () => {
  const texts = [
    composite("o/a@v1"),
    "a: [\n",
    "",
    "- a\n",
    composite("o/nan@v1", "x: .nan\n"),
    composite("o/self@v1", "x: &x [*x]\n"),
    composite("o/crlf@v1").replaceAll("\n", "\r\n"),
    composite("o/cr@v1").replaceAll("\n", "\r"),
    composite('"o/é\u2028@v1"', "2026-01-01: 2026-01-02\n"),
    composite("o/two@v1", "---\na: 1\n---\n"),
    // More JSON than loadYaml accepts.
    composite("o/long@v1", `x: ${"é".repeat(200000)}\n`),
    composite("docker://x:1"),
  ];
  const name = (i) => `actions/a${String(i).padStart(2, "0")}/action.yml`;
  const alone = texts.flatMap((text, i) => {
    const root = tempRoot();
    write(root, ".github/workflows/ci.yml", ONE_JOB);
    write(root, name(i), text);
    return checkCallerContract(root).warnings;
  });
  assert.equal(alone.length, texts.length);
  const root = tempRoot();
  write(root, ".github/workflows/ci.yml", ONE_JOB);
  texts.forEach((text, i) => write(root, name(i), text));
  assert.deepEqual(checkCallerContract(root).warnings, alone);

  // A Python that stops part way: the files it did not reach are read alone.
  const starts = countPython(() => {
    assert.deepEqual(checkCallerContract(root).warnings, alone);
  }, `case "$3" in *"for text in"*) '${process.execPath}' -e 'process.stdout.write("{\\"runs\\"")'; exit 137 ;; esac`);
  assert.equal(starts, 1 + 1 + texts.length);
});

test("a file whose JSON is over the limit is not built in memory (.github#488)", () => {
  const root = tempRoot();
  write(root, ".github/workflows/ci.yml", ONE_JOB);
  write(root, "actions/a/action.yml", composite("o/a@v1"));
  write(root, "actions/b/action.yml", `x: &x ${"y".repeat(20_000)}\nz: [${Array(10_000).fill("*x").join(", ")}]\n${composite("o/b@v1")}`);
  write(root, "actions/c/action.yml", composite("o/c@v1"));
  const peak = join(root, "peak");
  countPython(() => {
    assert.deepEqual(
      checkCallerContract(root).warnings.map((w) => w.rule),
      ["unpinned-uses", "yaml-parse", "unpinned-uses"],
    );
  }, `case "$3" in *"for text in"*) exec "$real" -I -c "$3
import resource
open('${peak}', 'w').write(str(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss))" ;; esac`);
  // About 200 MB of JSON; Python alone takes about 20 MB.
  assert.ok(Number(readFileSync(peak, "utf8")) < 100_000, `peak ${readFileSync(peak, "utf8")} KB`);
});

test("output over the limit is refused, also when Python ends with 0 (.github#488)", () => {
  const root = tempRoot();
  write(root, ".github/workflows/ci.yml", ONE_JOB);
  countPython(() => {
    assert.deepEqual(checkCallerContract(root).errors.map((e) => e.message), ["YAML parse error in .github/workflows/ci.yml"]);
  }, "trap 'exit 0' TERM; head -c 1100000 /dev/zero | tr '\\0' 1; sleep 1; exit 0");
});

test("files whose JSON is long together are still all checked (.github#488)", () => {
  const root = tempRoot();
  write(root, ".github/workflows/ci.yml", ONE_JOB);
  const long = `x: &x ${"y".repeat(9_000)}\nz: [${Array(100).fill("*x").join(", ")}]\n`;
  for (let i = 0; i < 12; i += 1) write(root, `actions/a${i}/action.yml`, composite(`o/r${i}@v1`, long));
  let warnings;
  const starts = countPython(() => {
    ({ warnings } = checkCallerContract(root));
  });
  assert.equal(new Set(warnings.map((w) => w.message.match(/o\/r\d+@v1/)[0])).size, 12);
  // The workflow, then two batches: one stops at about 8 MB.
  assert.equal(starts, 1 + 2);
});

test("an action named by many steps is not read once per step (.github#488)", () => {
  const root = tempRoot();
  const steps = ["./t/a", ...Array(2000).fill("./t/b")].map((uses) => `      - uses: ${uses}\n`).join("");
  write(root, ".github/workflows/ci.yml", workflow(`  a:\n    runs-on: ubuntu-latest\n    permissions: {}\n    steps:\n${steps}`));
  for (const name of ["a", "b"]) write(root, `t/${name}/action.yml`, composite(`o/${name}@v1`));
  const { readFileSync: read } = fs;
  let reads = 0;
  fs.readFileSync = (path, ...rest) => {
    if (String(path).endsWith("/t/b/action.yml")) reads += 1;
    return read(path, ...rest);
  };
  syncBuiltinESMExports();
  try {
    assert.equal(checkCallerContract(root).warnings.length, 2);
  } finally {
    fs.readFileSync = read;
    syncBuiltinESMExports();
  }
  assert.ok(reads >= 1 && reads <= 2, `${reads} reads`);
});

test("many folders deep in the tree do not make the check slow (.github#488)", () => {
  const root = tempRoot();
  write(root, ".github/workflows/ci.yml", ONE_JOB);
  const deep = join(root, "actions", ...Array(1200).fill("d"));
  for (let i = 0; i < 800; i += 1) mkdirSync(join(deep, `s${i}`), { recursive: true });
  write(root, `actions${"/d".repeat(1200)}/s799/action.yml`, composite("o/a@v1"));
  const ms = cpuMs(() => assert.equal(checkCallerContract(root).warnings.length, 1), 8000);
  assert.ok(ms < 8000, `${ms} ms of CPU time`);
});

test("isolated python ignores caller yaml.py", () => {
  const root = tempRoot();
  write(root, "yaml.py", "raise SystemExit('hijacked-yaml-import')\n");
  write(
    root,
    ".github/workflows/ci.yml",
    workflow(`  security:
    permissions:
      contents: read
    uses: singleton-sd/.github/.github/workflows/security-scan.yml@v1
  ci:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - uses: ${PIN}
`),
  );
  const previous = process.cwd();
  process.chdir(root);
  try {
    const result = checkCallerContract(root);
    assert.equal(result.errors.length, 0, result.errors.map((item) => item.message).join("\n"));
  } finally {
    process.chdir(previous);
  }
});

test("schema positions: env uses passes and unpinned step fails", () => {
  const envOnly = tempRoot();
  write(
    envOnly,
    ".github/workflows/ci.yml",
    workflow(`  ci:
    runs-on: ubuntu-latest
    permissions: {}
    env:
      uses: production
    steps:
      - uses: ${PIN}
`),
  );
  const envResult = checkCallerContract(envOnly);
  assert.equal(
    envResult.errors.length,
    0,
    envResult.errors.map((item) => item.message).join("\n"),
  );

  const unpinned = tempRoot();
  write(
    unpinned,
    ".github/workflows/ci.yml",
    workflow(`  ci:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - uses: actions/checkout@v4
`),
  );
  const unpinnedResult = checkCallerContract(unpinned);
  assert.ok(unpinnedResult.errors.some((item) => item.rule === "unpinned-uses"));
});

test("malformed YAML does not leak source into CLI output", () => {
  const marker = "UNIQUE_SENSITIVE_MARKER_9f3a";
  const root = tempRoot();
  write(
    root,
    ".github/workflows/ci.yml",
    `name: ci
on: pull_request
jobs:
  ci:
    runs-on: ubuntu-latest
    permissions: {}
    env:
      TOKEN: ${marker}
      BROKEN: ]
`,
  );
  const failed = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
  assert.equal(failed.status, 1, failed.stderr);
  assert.doesNotMatch(failed.stdout || "", new RegExp(marker));
  assert.doesNotMatch(failed.stderr || "", new RegExp(marker));
  assert.match(`${failed.stdout}\n${failed.stderr}`, /YAML parse error in /);
});

test("main() --help exits 0", () => {
  assert.equal(main(["--help"]), 0);
});

// .github#261: a thrown error is one encoded ::error:: line. runnerCommands
// (workflow-command.mjs) reads the log as the runner does.

test("a thrown error prints one encoded ::error:: line, not a raw report", () => {
  const root = join(tempRoot(), "x\r\n::stop-commands::y%");
  mkdirSync(join(root, ".github"), { recursive: true });
  writeFileSync(join(root, ".github/workflows"), ""); // a file, so reading the folder throws
  const cli = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
  assert.equal(cli.status, 1);
  const log = cli.stdout + cli.stderr;
  assert.deepEqual(runnerCommands(log), ["error"], log);
  assert.match(log, /^::error::.*x%0D%0A::stop-commands::y%25/m);
});
