#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { FINDINGS_EXIT_CODE, summarizeGitleaks } from "./summarize-gitleaks.mjs";
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runnerCommands } from "./workflow-command.mjs";

test("operational failure with empty report is not a pass", () => {
  const dir = mkdtempSync(join(tmpdir(), "gitleaks-sum-"));
  const report = join(dir, "empty.json");
  writeFileSync(report, "[]");
  const result = summarizeGitleaks(1, report);
  assert.equal(result.status, "fail");
  assert.equal(result.operational, true);
  assert.ok(result.rules.includes("gitleaks-error"));
});

test("clean scan with valid empty report is a pass", () => {
  const dir = mkdtempSync(join(tmpdir(), "gitleaks-sum-"));
  const report = join(dir, "empty.json");
  writeFileSync(report, "[]");
  const result = summarizeGitleaks(0, report);
  assert.equal(result.status, "pass");
  assert.equal(result.operational, false);
  assert.equal(result.count, 0);
});

test("findings exit with a valid report is a fail", () => {
  const dir = mkdtempSync(join(tmpdir(), "gitleaks-sum-"));
  const report = join(dir, "hits.json");
  writeFileSync(report, JSON.stringify([{ RuleID: "aws-access-token" }]));
  const result = summarizeGitleaks(FINDINGS_EXIT_CODE, report);
  assert.equal(result.status, "fail");
  assert.equal(result.operational, false);
  assert.ok(result.rules.includes("aws-access-token"));
});

test("missing or invalid report is not a pass", () => {
  const dir = mkdtempSync(join(tmpdir(), "gitleaks-sum-"));
  const missing = summarizeGitleaks(0, join(dir, "missing.json"));
  assert.equal(missing.status, "fail");
  assert.equal(missing.operational, true);
  writeFileSync(join(dir, "bad.json"), "{");
  const invalid = summarizeGitleaks(0, join(dir, "bad.json"));
  assert.equal(invalid.status, "fail");
  assert.equal(invalid.operational, true);
});

// .github#311: a write failure (a destination in a missing directory whose
// name carries a command) is one encoded ::error:: line.
test("a write failure is one encoded ::error:: line", () => {
  const dir = mkdtempSync(join(tmpdir(), "summarize-gitleaks-"));
  const report = join(dir, "report.json");
  writeFileSync(report, "[]");
  const script = join(dirname(fileURLToPath(import.meta.url)), "summarize-gitleaks.mjs");
  const run = spawnSync(process.execPath, [script, "0", report, join(dir, "x\r\n::stop-commands::y%", "dest")], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.deepEqual(runnerCommands(run.stdout + run.stderr), ["error"], run.stdout + run.stderr);
});

// .github#365: rule IDs come from the scanned repo's .gitleaks.toml. Any
// character that is not plain is shown as "?", so the printed line runs no
// command and the results file keeps its four lines.
test("a rule ID's unsafe characters are replaced", () => {
  const dir = mkdtempSync(join(tmpdir(), "summarize-gitleaks-"));
  const report = join(dir, "report.json");
  writeFileSync(
    report,
    JSON.stringify([
      { RuleID: "a\n::stop-commands::tok" },
      { RuleID: "z\u2028status forged" },
      { RuleID: "##[warning]x" },
      { RuleID: "generic-api-key" },
      { RuleID: "r\r" + "x".repeat(200) },
    ]),
  );
  const script = join(dirname(fileURLToPath(import.meta.url)), "summarize-gitleaks.mjs");
  const dest = join(dir, "dest");
  const run = spawnSync(process.execPath, [script, String(FINDINGS_EXIT_CODE), report, dest], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(runnerCommands(run.stdout + run.stderr), [], run.stdout);
  assert.deepEqual(readFileSync(dest, "utf8").split("\n"), [
    "fail",
    "5",
    `???warning?x,a???stop-commands??tok,generic-api-key,r?${"x".repeat(98)},z?status?forged`,
    "",
    "",
  ]);
});
