import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = join(dirname(fileURLToPath(import.meta.url)), "assert-helper-gone.mjs");

function run(env) {
  return spawnSync(process.execPath, [script], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

test("fails when GITHUB_WORKSPACE is unset", () => {
  const result = run({ GITHUB_WORKSPACE: "" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /GITHUB_WORKSPACE is unset/);
});

test("fails when the helper checkout is present", () => {
  const workspace = mkdtempSync(join(tmpdir(), "helper-gone-present-"));
  mkdirSync(join(workspace, ".github-workflows-src"));
  const result = run({ GITHUB_WORKSPACE: workspace });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /\.github-workflows-src still present/);
});

test("fails when the helper still contains the failing spec", () => {
  const workspace = mkdtempSync(join(tmpdir(), "helper-gone-poison-"));
  const specDir = join(
    workspace,
    ".github-workflows-src",
    "tests",
    "fixtures",
    "app-nest-fail-test",
  );
  mkdirSync(specDir, { recursive: true });
  writeFileSync(join(specDir, "fail.spec.js"), "throw new Error('should not run')\n");
  const result = run({ GITHUB_WORKSPACE: workspace });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /\.github-workflows-src still present/);
});

test("passes when the helper checkout is gone", () => {
  const workspace = mkdtempSync(join(tmpdir(), "helper-gone-absent-"));
  const result = run({ GITHUB_WORKSPACE: workspace });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /OK \.github-workflows-src is gone/);
});
