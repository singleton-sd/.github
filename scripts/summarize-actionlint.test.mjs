#!/usr/bin/env node
import assert from "node:assert/strict";
import { test } from "node:test";

import { summarizeActionlint } from "./summarize-actionlint.mjs";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runnerCommands } from "./workflow-command.mjs";

test("structured JSON diagnostics are counted as file:line:kind", () => {
  const output = JSON.stringify([
    { filepath: ".github/workflows/ci.yml", line: 4, kind: "expression", snippet: "ignored" },
    { filepath: ".github/workflows/ci.yml", line: 8, kind: "syntax-check" },
  ]);
  const result = summarizeActionlint(1, output);
  assert.equal(result.status, "fail");
  assert.equal(result.count, 2);
  assert.deepEqual(result.rules, ["expression", "syntax-check"]);
  assert.ok(result.printed.includes(".github/workflows/ci.yml:4:expression"));
  assert.ok(result.printed.includes(".github/workflows/ci.yml:8:syntax-check"));
});

test("source snippets never reach the summary", () => {
  const marker = "FAKE_TOKEN_SNIPPET_7c1e";
  const json = JSON.stringify([
    {
      message: `run: echo x:y:${marker}`,
      filepath: ".github/workflows/ci.yml",
      line: 12,
      kind: "expression",
      snippet: `run: echo x:y:${marker} '\${{ nonexistent.secret }}'`,
    },
  ]);
  const fromJson = summarizeActionlint(1, json);
  const jsonBlob = `${fromJson.printed.join("\n")}\n${fromJson.rules.join(",")}`;
  assert.doesNotMatch(jsonBlob, new RegExp(marker));
  assert.ok(fromJson.printed.includes(".github/workflows/ci.yml:12:expression"));

  const defaultish = [
    `.github/workflows/ci.yml:12:13: expression: unexpected token`,
    `run: echo x:y:${marker} '\${{ nonexistent.secret }}'`,
  ].join("\n");
  const fromText = summarizeActionlint(1, defaultish);
  const textBlob = `${fromText.printed.join("\n")}\n${fromText.rules.join(",")}`;
  assert.doesNotMatch(textBlob, new RegExp(marker));
});

// .github#311: a read failure (an output file path carrying a command) is
// one encoded ::error:: line.
test("a read failure is one encoded ::error:: line", () => {
  const dir = mkdtempSync(join(tmpdir(), "summarize-actionlint-"));
  const script = join(dirname(fileURLToPath(import.meta.url)), "summarize-actionlint.mjs");
  const run = spawnSync(process.execPath, [script, "1", join(dir, "x\r\n::stop-commands::y%"), join(dir, "dest")], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.deepEqual(runnerCommands(run.stdout + run.stderr), ["error"], run.stdout + run.stderr);
});

// .github#365: the file name comes from the scanned repo, so its line runs
// no workflow command.
test("a file name carrying a command runs none", () => {
  const output = JSON.stringify([
    { filepath: ".github/workflows/a\n::stop-commands::tok.yml", line: 1, kind: "syntax-check" },
    { filepath: ".github/workflows/##[warning]b.yml", line: 2, kind: "expression" },
  ]);
  const result = summarizeActionlint(1, output);
  assert.equal(result.count, 2);
  assert.deepEqual(runnerCommands(result.printed.join("\n")), [], result.printed.join("\n"));
});
