#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkCallerContract,
  classifyUses,
  loadBannedSteps,
  main,
} from "./check-caller-contract.mjs";
import { runnerCommands } from "./workflow-command.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "check-caller-contract.mjs");
const PIN = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";

function tempRoot() {
  return mkdtempSync(join(tmpdir(), "caller-contract-"));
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
  const root = join(mkdtempSync(join(tmpdir(), "caller-contract-")), "x\r\n::stop-commands::y%");
  mkdirSync(join(root, ".github"), { recursive: true });
  writeFileSync(join(root, ".github/workflows"), ""); // a file, so reading the folder throws
  const cli = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
  assert.equal(cli.status, 1);
  const log = cli.stdout + cli.stderr;
  assert.deepEqual(runnerCommands(log), ["error"], log);
  assert.match(log, /^::error::.*x%0D%0A::stop-commands::y%25/m);
});
