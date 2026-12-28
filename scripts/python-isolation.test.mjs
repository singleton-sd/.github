// Every Python run by a shared script, action or reusable workflow uses -I
// (.github#325). Without it Python puts the current directory (or the
// script's) first on sys.path, so a json.py in a caller checkout would be
// imported in place of the standard library, in jobs that hold tokens.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadYaml } from "./lint-contract.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Being changed elsewhere: remove each entry when that PR merges.
const PENDING = new Map([["scripts/setup-pnpm-node-guard.sh", "#313"]]);

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );
}

/** Shell and YAML: a python3 command whose first argument is not -I. */
export function unisolatedLines(text) {
  return text
    .split("\n")
    .map((line, i) => [i + 1, line])
    .filter(([, line]) => !/^\s*#/.test(line))
    .filter(([, line]) => /(^|[\s"'(`|;&{])python3[ \t]+(?!-I(\s|$))\S/.test(line))
    .map(([n]) => n);
}

/** JavaScript: spawnSync/execFileSync("python3", [first, ...]) without -I first. */
export function unisolatedSpawns(text) {
  return [...text.matchAll(/\(\s*"python3",\s*\[\s*"([^"]*)"/g)]
    .filter((m) => m[1] !== "-I")
    .map((m) => text.slice(0, m.index + m[0].indexOf("python3")).split("\n").length);
}

function sharedFiles() {
  const scripts = readdirSync(join(ROOT, "scripts"))
    .filter((f) => /\.(sh|mjs|py)$/.test(f) && !/\.test\.(sh|mjs)$/.test(f))
    .map((f) => join(ROOT, "scripts", f));
  const actions = walk(join(ROOT, "actions")).filter((f) => /action\.ya?ml$/.test(f));
  // self-ci and self-test run on this repository only, never on a caller.
  const workflows = readdirSync(join(ROOT, ".github/workflows"))
    .filter((f) => /\.ya?ml$/.test(f) && !/^self-/.test(f))
    .map((f) => join(ROOT, ".github/workflows", f));
  return [...scripts, ...actions, ...workflows];
}

test("shared scripts, actions and reusable workflows run python3 with -I", () => {
  const bad = [];
  for (const file of sharedFiles()) {
    const rel = relative(ROOT, file);
    if (PENDING.has(rel)) continue;
    const text = readFileSync(file, "utf8");
    const lines = file.endsWith(".mjs") ? unisolatedSpawns(text) : unisolatedLines(text);
    for (const n of lines) bad.push(`${rel}:${n}`);
  }
  assert.deepEqual(bad, [], `python3 without -I (add -I): ${bad.join(", ")}`);
});

test("the python3 check catches the forms the scripts use", () => {
  for (const form of [
    "python3 -c 'import json'",
    "x=\"$(python3 - \"$f\" <<'PY'",
    "  printf x | python3 -c 'import sys'",
    "python3 \"${repo}/scripts/x.py\"",
    "if ! python3 -c 'x'; then",
  ]) {
    assert.deepEqual(unisolatedLines(form), [1], form);
  }
  for (const form of [
    "python3 -I -c 'import json'",
    "python3 -I - <<'PY'",
    "# uses python3 so it",
    "sudo apt-get install -y python3-yaml",
    "echo \"::error::python3-yaml is missing\"",
  ]) {
    assert.deepEqual(unisolatedLines(form), [], form);
  }
  assert.deepEqual(unisolatedSpawns('spawnSync(\n  "python3",\n  [\n    "-c",'), [2]);
  assert.deepEqual(unisolatedSpawns('spawnSync("python3", ["-I", "-c"'), []);
});

test("pending exemptions still exist, so a stale entry is noticed", () => {
  for (const [rel] of PENDING) {
    assert.ok(sharedFiles().some((f) => relative(ROOT, f) === rel), `${rel} is gone: drop it from PENDING`);
  }
});

// Jobs that hold a write token (or id-token) and check the caller's repo out
// at the workspace root: setup-node runs yarn --version there, so each
// setup-node step sets YARN_IGNORE_PATH (.github#325).
test("token jobs with a caller checkout set YARN_IGNORE_PATH on setup-node", () => {
  const found = [];
  for (const file of sharedFiles().filter((f) => f.includes(".github/workflows/"))) {
    const wf = loadYaml(readFileSync(file, "utf8")) || {};
    for (const [name, job] of Object.entries(wf.jobs || {})) {
      const perms = job.permissions;
      if (!perms || typeof perms !== "object" || !Object.values(perms).includes("write")) continue;
      const steps = job.steps || [];
      const rootCheckout = steps.findIndex(
        (s) => String(s.uses || "").startsWith("actions/checkout@") && !(s.with && s.with.path),
      );
      if (rootCheckout < 0) continue;
      steps.slice(rootCheckout).forEach((s) => {
        if (!String(s.uses || "").startsWith("actions/setup-node@")) return;
        found.push(`${relative(ROOT, file)}:${name}`);
        assert.equal(s.env?.YARN_IGNORE_PATH, "1", `${relative(ROOT, file)} ${name}: setup-node needs YARN_IGNORE_PATH "1"`);
      });
    }
  }
  // The two known today; a new one is checked the same way.
  for (const want of [".github/workflows/lib-publish.yml:tag", ".github/workflows/release-version.yml:push"]) {
    assert.ok(found.includes(want), `${want} not found by the check`);
  }
});
