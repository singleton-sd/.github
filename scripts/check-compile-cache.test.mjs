import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compileCacheErrors } from "./check-compile-cache.mjs";
import { loadYaml } from "./lint-contract.mjs";

const SCRIPT = fileURLToPath(new URL("./check-compile-cache.mjs", import.meta.url));
const errors = (text) => compileCacheErrors(loadYaml(text));
const ENV = 'env:\n  NODE_DISABLE_COMPILE_CACHE: "1"\n  DISABLE_V8_COMPILE_CACHE: "1"\n';
const jobs = (extra = "") => `on: push\n${ENV}jobs:\n  a:\n    runs-on: x\n${extra}    steps:\n      - run: npm ci\n`;
const action = (steps) => `name: x\nruns:\n  using: composite\n  steps:\n${steps}`;
const STEP = '    - name: a\n      shell: bash\n      env:\n        NODE_DISABLE_COMPILE_CACHE: "1"\n        DISABLE_V8_COMPILE_CACHE: "1"\n      run: npm ci\n';

function run(files) {
  const root = mkdtempSync(join(tmpdir(), "compile-cache-"));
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

test("a workflow must set it at the top, not only in a job or as another value", () => {
  assert.deepEqual(errors(jobs()), []);
  const off = '    env:\n      NODE_DISABLE_COMPILE_CACHE: "1"\n      DISABLE_V8_COMPILE_CACHE: "1"\n';
  assert.match(errors(jobs(off).replace(ENV, "")).join("\n"), /top-level env must set/);
  for (const value of ['"0"', '""', "true", "${{ inputs.x }}"]) {
    assert.match(errors(jobs().replace('"1"', value)).join("\n"), /top-level env must set/, value);
  }
  assert.match(
    errors(jobs().replace("  DISABLE_V8_COMPILE_CACHE: \"1\"\n", "")).join("\n"),
    /top-level env must set/,
  );
});

test("no env, script or other text may name the cache again", () => {
  for (const extra of [
    '    env:\n      NODE_DISABLE_COMPILE_CACHE: ""\n',
    "    env:\n      NODE_COMPILE_CACHE: /tmp/x\n",
    "    env:\n      node_compile_cache: /tmp/x\n",
  ]) {
    assert.match(errors(jobs(extra)).join("\n"), /names Node's compile cache/, extra);
  }
  assert.match(
    errors(jobs().replace('DISABLE_V8_COMPILE_CACHE: "1"', 'DISABLE_V8_COMPILE_CACHE: "0"')).join("\n"),
    /names Yarn 1's compile cache/,
  );
  for (const line of ["unset NODE_DISABLE_COMPILE_CACHE; npm ci", 'echo "NODE_COMPILE_CACHE=x" >> "$GITHUB_ENV"']) {
    assert.match(errors(jobs().replace("npm ci", `|\n          ${line}`)).join("\n"), /"run" names Node's compile cache/, line);
  }
});

test("every step of a composite action must set it", () => {
  assert.deepEqual(errors(action(STEP)), []);
  assert.deepEqual(errors(action(`${STEP}    - uses: x/y@z\n`)), ['step 2 must set NODE_DISABLE_COMPILE_CACHE: "1" and DISABLE_V8_COMPILE_CACHE: "1" in its env']);
  assert.match(errors(action(STEP).replace('"1"', '"0"')).join("\n"), /step "a" must set/);
  assert.match(errors(action(STEP).replace("composite", "node24")).join("\n"), /cannot read it/);
  assert.match(errors("name: x\nruns:\n  using: composite\n").join("\n"), /cannot read it/);
});

test("the command names each bad file, and fails on a file or folder it cannot read", () => {
  const wf = ".github/workflows/a.yml";
  assert.deepEqual(run({ [wf]: jobs(), "actions/x/action.yml": action(STEP) }), [0, "check-compile-cache: 2 workflows and actions turn Node's and Yarn 1's compile caches off\n"]);
  const [code, out] = run({ [wf]: jobs(), "actions/x/action.yml": action("    - run: npm ci\n      shell: bash\n") });
  assert.equal(code, 1);
  assert.match(out, /^FAIL actions\/x\/action\.yml: step 1 must set/m);
  assert.equal(run({ [wf]: "a: [" })[0], 2);
  assert.equal(run({})[0], 2);
});
