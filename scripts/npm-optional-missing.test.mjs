// Tests for scripts/npm-optional-missing.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runnerCommands } from "./workflow-command.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "npm-optional-missing.mjs");
const run = (dir) => spawnSync(process.execPath, [script, dir], { encoding: "utf8" });

test("lists a missing optional package built for this platform", () => {
  const dir = mkdtempSync(join(tmpdir(), "npm-optional-missing-"));
  const lock = {
    packages: {
      "node_modules/here": { optional: true, os: [process.platform], cpu: [process.arch] },
      "node_modules/gone": { optional: true, os: [process.platform], cpu: [process.arch] },
      "node_modules/other-os": { optional: true, os: ["!" + process.platform] },
    },
  };
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify(lock));
  mkdirSync(join(dir, "node_modules", "here"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "here", "package.json"), "{}");
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "node_modules/gone\n");
});

// .github#311: an invalid lock file is one encoded ::error:: line on stderr,
// even when the JSON error quotes text that carries a command. The text is
// short enough that V8 quotes all of it, so a raw message would put the
// whole ::x:: command on a line of its own.
test("an invalid lock file is one encoded ::error:: line", () => {
  const dir = mkdtempSync(join(tmpdir(), "npm-optional-missing-"));
  writeFileSync(join(dir, "package-lock.json"), "\r\n::x::y%");
  const r = run(dir);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.deepEqual(runnerCommands(r.stdout + r.stderr), ["error"], r.stderr);
});
