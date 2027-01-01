import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PNPM_SETUP_TMPDIR, pnpmTmpdirErrors } from "./check-pnpm-tmpdir.mjs";
import { loadYaml } from "./lint-contract.mjs";

const SCRIPT = fileURLToPath(new URL("./check-pnpm-tmpdir.mjs", import.meta.url));
const errors = (text) => pnpmTmpdirErrors(loadYaml(text));
const PIN = "pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115";
const ENV = `env:\n          TMPDIR: ${PNPM_SETUP_TMPDIR}\n`;
const jobs = (step) => `on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n${step}`;
const action = (steps) => `name: x\nruns:\n  using: composite\n  steps:\n${steps}`;
const STEP = `    - name: Set up pnpm\n      ${ENV}      uses: ${PIN}\n`;

function run(files) {
  const root = mkdtempSync(join(tmpdir(), "pnpm-tmpdir-"));
  try {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    const r = spawnSync(process.execPath, [SCRIPT, root], { encoding: "utf8" });
    return [r.status, r.stdout + r.stderr];
  } finally {
    rmSync(root, { recursive: true });
  }
}

test("this repository passes", () => {
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("a pnpm/action-setup step without TMPDIR fails and names the step", () => {
  const missing = jobs(`      - name: Set up pnpm\n        uses: ${PIN}\n`);
  assert.deepEqual(errors(missing), [
    `job "a" step "Set up pnpm" must set TMPDIR: ${PNPM_SETUP_TMPDIR}`,
  ]);
  const unnamed = jobs(`      - uses: ${PIN}\n`);
  assert.match(errors(unnamed).join("\n"), /step 1 must set TMPDIR/);
});

test("only the two exact RUNNER_TEMP folders are allowed", () => {
  const ok = jobs(`      - name: Set up pnpm\n        ${ENV}        uses: ${PIN}\n`);
  assert.deepEqual(errors(ok), []);
  const visual = jobs(
    `      - name: Set up pnpm\n        env:\n          TMPDIR: \${{ runner.temp }}/visual-deps-tmp\n        uses: ${PIN}\n`,
  );
  assert.deepEqual(errors(visual), []);
  for (const value of ["/tmp", "${{ runner.temp }}/other", "${{ runner.temp }}/pnpm-setup-tmp/x", ""]) {
    const text = jobs(
      `      - name: Set up pnpm\n        env:\n          TMPDIR: ${JSON.stringify(value).slice(1, -1)}\n        uses: ${PIN}\n`,
    );
    assert.match(errors(text).join("\n"), /must set TMPDIR/, value);
  }
});

test("a composite action's pnpm/action-setup is checked too", () => {
  assert.deepEqual(errors(action(STEP)), []);
  assert.deepEqual(errors(action("    - uses: x/y@z\n")), []);
  assert.match(errors(action(`    - name: Set up pnpm\n      uses: ${PIN}\n`)).join("\n"), /step "Set up pnpm" must set/);
  assert.match(errors(action(STEP).replace("composite", "node24")).join("\n"), /cannot read it/);
});

test("the command names each bad file, and fails on a file or folder it cannot read", () => {
  const wf = ".github/workflows/a.yml";
  assert.deepEqual(run({ [wf]: jobs(`      - run: echo\n`), "actions/x/action.yml": action("    - run: echo\n      shell: bash\n") }), [
    0,
    "check-pnpm-tmpdir: 2 workflows and actions give pnpm setup its own temp folder\n",
  ]);
  const [code, out] = run({ [wf]: jobs(`      - name: Set up pnpm\n        uses: ${PIN}\n`) });
  assert.equal(code, 1);
  assert.match(out, /^FAIL \.github\/workflows\/a\.yml: job "a" step "Set up pnpm" must set TMPDIR/m);
  assert.equal(run({ [wf]: "a: [" })[0], 2);
  assert.equal(run({})[0], 2);
});
