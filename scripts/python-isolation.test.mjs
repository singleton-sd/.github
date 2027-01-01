// Every Python run by a shared script, action or reusable workflow uses -I
// (.github#325). Without it Python puts the current directory (or the
// script's) first on sys.path, so a json.py in a caller checkout would be
// imported in place of the standard library, in jobs that hold tokens.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import { test } from "node:test";
import { createHash } from "node:crypto";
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
    .filter(([, line]) =>
      /(^|[\s"'(`|;&{/])python3?(\.[0-9]+)?[ \t]+(?!-I(\s|$))\S/.test(line),
    )
    .map(([n]) => n);
}

/** JavaScript: spawnSync/execFileSync("python3", [first, ...]) without -I first. */
export function unisolatedSpawns(text) {
  return [...text.matchAll(/\(\s*["']python3?["'],\s*\[\s*["']([^"']*)["']/g)]
    .filter((m) => m[1] !== "-I")
    .map(
      (m) =>
        text.slice(0, m.index + m[0].indexOf("python3")).split("\n").length,
    );
}

function sharedFiles() {
  const scripts = readdirSync(join(ROOT, "scripts"))
    .filter((f) => /\.(sh|mjs)$/.test(f) && !/\.test\.(sh|mjs)$/.test(f))
    .map((f) => join(ROOT, "scripts", f));
  const actions = walk(join(ROOT, "actions")).filter((f) =>
    /action\.ya?ml$/.test(f),
  );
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
    const lines = file.endsWith(".mjs")
      ? unisolatedSpawns(text)
      : unisolatedLines(text);
    for (const n of lines) bad.push(`${rel}:${n}`);
  }
  assert.deepEqual(bad, [], `python3 without -I (add -I): ${bad.join(", ")}`);
});

test("the python3 check catches the forms the scripts use", () => {
  for (const form of [
    "python3 -c 'import json'",
    'x="$(python3 - "$f" <<\'PY\'',
    "  printf x | python3 -c 'import sys'",
    'python3 "${repo}/scripts/x.py"',
    "if ! python3 -c 'x'; then",
    "/usr/bin/python3 -c 'x'",
    "python -c 'x'",
    "python3.12 -c 'x'",
  ]) {
    assert.deepEqual(unisolatedLines(form), [1], form);
  }
  for (const form of [
    "python3 -I -c 'import json'",
    "python3 -I - <<'PY'",
    "# uses python3 so it",
    "sudo apt-get install -y python3-yaml",
    'echo "::error::python3-yaml is missing"',
  ]) {
    assert.deepEqual(unisolatedLines(form), [], form);
  }
  assert.deepEqual(
    unisolatedSpawns('spawnSync(\n  "python3",\n  [\n    "-c",'),
    [2],
  );
  assert.deepEqual(unisolatedSpawns('spawnSync("python3", ["-I", "-c"'), []);
  assert.deepEqual(unisolatedSpawns("execFileSync('python3', ['-c'"), [1]);
});

test("pending exemptions still need it, so a stale entry is noticed", () => {
  for (const [rel, pr] of PENDING) {
    const text = readFileSync(join(ROOT, rel), "utf8");
    assert.ok(
      unisolatedLines(text).length > 0,
      `${rel} now uses -I everywhere (${pr} merged?): drop it from PENDING`,
    );
  }
});
// A job holds a token if it has a write permission (id-token included; its
// own or, when it sets none, the workflow's) or mints a GitHub App token in
// a step. Generated nested-pin steps never run: only their exact condition
// counts, so `github.run_attempt == 0 || inputs.x` still runs (.github#345).
const NEVER = /^(?:\$\{\{\s*)?github\.run_attempt == 0(?:\s*\}\})?$/;
const runs = (s) => !NEVER.test(String(s.if ?? "").trim());

const writes = (perms) =>
  perms === "write-all" ||
  (perms != null &&
    typeof perms === "object" &&
    Object.values(perms).includes("write"));

function holdsToken(job, wf = {}) {
  if (writes(job.permissions ?? wf.permissions)) return true;
  return (job.steps || []).filter(runs).some((s) => {
    const uses = String(s.uses || "");
    return (
      uses.startsWith("actions/create-github-app-token@") ||
      uses.includes("/actions/release-app-token")
    );
  });
}

// Token jobs that keep the caller's checkout at the workspace root because a
// third-party action there hardcodes GITHUB_WORKSPACE as its repository
// (.github#334). Reviewed at the pinned SHAs: their steps and actions run
// only bash, coreutils, git, gh, rsync, curl and python3 -I there. EXEMPT_SNAPSHOTS below makes any change re-reviewed.
const ROOT_CHECKOUT_EXEMPT = new Map([
  [
    ".github/workflows/pages-deploy.yml:deploy",
    "JamesIves/github-pages-deploy-action and rossjrw/pr-preview-action run git in GITHUB_WORKSPACE",
  ],
  [
    ".github/workflows/db-template-sync.yml:sync",
    "AndreasAugustin/actions-template-sync runs git and gh in GITHUB_WORKSPACE, hooks off",
  ],
]);

function tokenJobs() {
  const jobs = [];
  for (const file of sharedFiles().filter((f) =>
    f.includes(".github/workflows/"),
  )) {
    const rel = relative(ROOT, file);
    const wf = loadYaml(readFileSync(file, "utf8")) || {};
    for (const [name, job] of Object.entries(wf.jobs || {})) {
      if (!job.uses && holdsToken(job, wf))
        jobs.push({ id: `${rel}:${name}`, job });
    }
  }
  return jobs;
}

// A checkout that may be the caller's repository. Fails closed (.github#368):
// everything but this repository counts, whether no repository:, any
// expression but job.workflow_repository (github.repository, a fork head,
// inputs.repo, github.repository_owner/x), or a literal owner/name (the
// caller could be that repository) other than singleton-sd/.github.
const namesCaller = (repo) => {
  const r = String(repo ?? "").trim();
  if (r === "singleton-sd/.github") return false;
  return !/^\$\{\{\s*job\.workflow_repository\s*\}\}$/.test(r);
};
// A path that stays a folder below the workspace (`./`, `caller/..` don't).
const underWorkspace = (p) => {
  // An expression could name the workspace itself.
  if (String(p ?? "").includes("${{")) return false;
  const n = posix.normalize(String(p ?? "."));
  return n !== "." && n !== "./" && !n.startsWith("..") && !posix.isAbsolute(n);
};

test("the token-job helpers catch the forms a job could hide behind (.github#345)", () => {
  const mint = { uses: "actions/create-github-app-token@x" };
  assert.ok(
    holdsToken({
      steps: [{ ...mint, if: "${{ github.run_attempt == 0 || inputs.x }}" }],
    }),
  );
  assert.ok(
    !holdsToken({ steps: [{ ...mint, if: "${{ github.run_attempt == 0 }}" }] }),
  );
  assert.ok(holdsToken({ permissions: "write-all" }));
  assert.ok(holdsToken({}, { permissions: { contents: "write" } }));
  assert.ok(holdsToken({}, { permissions: "write-all" }));
  assert.ok(
    !holdsToken(
      { permissions: { contents: "read" } },
      { permissions: "write-all" },
    ),
  );
  for (const repo of [
    undefined,
    "",
    "${{ github.repository }}",
    "${{ github.event.repository.full_name }}",
    "${{ github.event.pull_request.head.repo.full_name }}",
    "${{ github.repository_owner }}/site",
    "${{ inputs.repo }}",
    "${{ inputs.repo || job.workflow_repository }}",
    "singleton-sd/kit-ui",
  ])
    assert.ok(namesCaller(repo), String(repo));
  assert.ok(!namesCaller("${{ job.workflow_repository }}"));
  assert.ok(!namesCaller("${{job.workflow_repository}}"));
  assert.ok(!namesCaller("singleton-sd/.github"));
  for (const p of [
    undefined,
    ".",
    "./",
    "caller/..",
    "caller/../.",
    "../x",
    "/tmp/x",
    "${{ github.workspace }}",
    "${{ inputs.path }}",
  ])
    assert.ok(!underWorkspace(p), String(p));
  for (const p of ["caller", "./caller", "caller/"])
    assert.ok(underWorkspace(p), p);
});

// Token jobs never check the caller's repo out at the workspace root:
// setup-node (yarn --version), azure/login and az run there, and az is a
// Python process (.github#325). They use path: caller.
// Caller checkouts in token jobs, and those at the workspace root.
function rootCheckouts(jobs) {
  const callerCheckouts = [];
  const atRoot = [];
  for (const { id, job } of jobs) {
    for (const s of job.steps || []) {
      if (!String(s.uses || "").startsWith("actions/checkout@")) continue;
      const w = s.with || {};
      if (!namesCaller(w.repository)) continue;
      callerCheckouts.push(id);
      if (!ROOT_CHECKOUT_EXEMPT.has(id) && !underWorkspace(w.path))
        atRoot.push(id);
    }
  }
  return { callerCheckouts, atRoot };
}

test("token jobs check the caller out under caller/, never at the workspace root", () => {
  const { callerCheckouts, atRoot } = rootCheckouts(tokenJobs());
  assert.deepEqual(
    atRoot,
    [],
    "check the caller out with a path (caller), not at the workspace root",
  );
  for (const want of [
    ".github/workflows/lib-publish.yml:tag",
    ".github/workflows/release-version.yml:push",
    ...ROOT_CHECKOUT_EXEMPT.keys(),
  ]) {
    assert.ok(callerCheckouts.includes(want), `${want} not found by the check`);
  }
});

test("the root-checkout check catches each form in a job (.github#345)", () => {
  const checkout = (w) => ({ uses: "actions/checkout@x", with: w });
  const jobs = [
    [{}, true],
    [{ path: "./" }, true],
    [{ path: "caller/.." }, true],
    [{ path: "${{ github.workspace }}" }, true],
    [{ repository: "${{ github.event.repository.full_name }}" }, true],
    [
      { repository: "${{ github.event.pull_request.head.repo.full_name }}" },
      true,
    ],
    [{ repository: "${{ inputs.repo }}", path: "./" }, true],
    [{ repository: "${{ github.repository }}", path: "caller" }, false],
    [{ path: "caller" }, false],
    [{ repository: "${{ job.workflow_repository }}" }, false],
  ].map(([w, bad], i) => ({
    id: `fixture:${i}`,
    bad,
    job: { steps: [checkout(w)] },
  }));
  const { atRoot } = rootCheckouts(jobs);
  assert.deepEqual(
    atRoot,
    jobs.filter((j) => j.bad).map((j) => j.id),
  );
});

// An exempt job is pinned by a hash of the whole job and the workflow's
// triggers (input defaults included), env, defaults and permissions. Any change fails here until someone re-checks that the job
// still runs only the reviewed tools (above) among the caller's files and updates the hash.
// A deny-list of tool names can't promise that; a re-review can.
const EXEMPT_SNAPSHOTS = new Map([
  [
    ".github/workflows/pages-deploy.yml:deploy",
    // Re-checked for .github#279: only the create-github-app-token pin moved
    // (v3.4.0 to v3.5.0); the action runs nothing from the workspace. For
    // .github#453: only NODE_DISABLE_COMPILE_CACHE was added to the env. For
    // .github#481: DISABLE_V8_COMPILE_CACHE=1 was added beside it.
    "1d7baa3ef239f1f728d9512f2b7ed6fea4b30c46fe89214e430e4b5c1bf88b8b",
  ],
  [
    ".github/workflows/db-template-sync.yml:sync",
    // Re-checked for .github#279: only the two create-github-app-token pins
    // moved (v3.4.0 to v3.5.0); the action runs nothing from the workspace. For
    // .github#453: only NODE_DISABLE_COMPILE_CACHE was added to the env. For
    // .github#484: only the runner changed, with the input that picks it. For
    // .github#481: DISABLE_V8_COMPILE_CACHE=1 was added beside NODE_DISABLE.
    "4d83097319ac9b4d1c508520e2a514b0b64ab7067722ad1bfb24c1eb01c8ac2c",
  ],
]);

function exemptSnapshot(wf, job) {
  // The whole job (steps, env, runs-on, container, services, permissions,
  // if), the jobs it needs, and what the workflow adds to every job.
  const body = JSON.stringify({
    workflow: {
      // PyYAML reads the `on:` key as true; its inputs' defaults feed the job.
      on: wf.on ?? wf.true ?? null,
      env: wf.env ?? null,
      defaults: wf.defaults ?? null,
      permissions: wf.permissions ?? null,
    },
    job,
    // The jobs it needs: their outputs feed it (db-template-sync's check
    // picks the repository the token is minted for; .github#345).
    needs: Object.fromEntries(
      [job.needs ?? []].flat().map((n) => [n, wf.jobs?.[n] ?? null]),
    ),
  });
  return createHash("sha256").update(body).digest("hex");
}

test("root-checkout exemptions are re-checked whenever they change", () => {
  assert.deepEqual(
    [...EXEMPT_SNAPSHOTS.keys()].sort(),
    [...ROOT_CHECKOUT_EXEMPT.keys()].sort(),
  );
  for (const [id, want] of EXEMPT_SNAPSHOTS) {
    const [rel, name] = id.split(":");
    const wf = loadYaml(readFileSync(join(ROOT, rel), "utf8")) || {};
    const job = wf.jobs?.[name];
    assert.ok(
      job,
      `${id} is gone: drop it from ROOT_CHECKOUT_EXEMPT and EXEMPT_SNAPSHOTS`,
    );
    assert.equal(
      exemptSnapshot(wf, job),
      want,
      `${id} changed. It keeps the caller's checkout at the workspace root while holding a token ` +
        `(${ROOT_CHECKOUT_EXEMPT.get(id)}). Check that every step still runs only the reviewed tools (bash, coreutils, git, gh, rsync, curl, python3 -I) there ` +
        `(no setup-node, az, node, npm, yarn, pnpm, python without -I, make or checkout scripts), ` +
        `then put the new hash in EXEMPT_SNAPSHOTS.`,
    );
  }
});

// lib-publish's token jobs and release-version's push start from an empty
// workspace and run setup-node without its package-manager cache or a Yarn
// path, so nothing a reused workspace kept runs (.github#325, .github#334).
test("release token jobs clear the workspace before setup-node", () => {
  const byId = new Map(tokenJobs().map(({ id, job }) => [id, job]));
  for (const id of [
    ".github/workflows/lib-publish.yml:tag",
    ".github/workflows/lib-publish.yml:record",
    ".github/workflows/lib-publish.yml:publish",
    ".github/workflows/release-version.yml:push",
  ]) {
    const steps = byId.get(id)?.steps?.filter(runs);
    assert.ok(steps, `${id} not found`);
    assert.equal(
      steps.findIndex((s) => s.name === "Clear the workspace") >= 0,
      true,
      `${id}: no "Clear the workspace" step`,
    );
    const clear = steps.findIndex((s) => s.name === "Clear the workspace");
    steps.forEach((s, i) => {
      const uses = String(s.uses || "");
      if (
        uses.startsWith("actions/checkout@") ||
        uses.startsWith("actions/setup-node@")
      ) {
        assert.ok(
          i > clear,
          `${id}: ${s.name} runs before the workspace is cleared`,
        );
      }
      if (uses.startsWith("actions/setup-node@")) {
        assert.equal(
          String(s.with?.["package-manager-cache"]),
          "false",
          `${id}: ${s.name} needs package-manager-cache: false`,
        );
        assert.equal(
          s.env?.YARN_IGNORE_PATH,
          "1",
          `${id}: ${s.name} needs YARN_IGNORE_PATH "1"`,
        );
      }
    });
  }
});
