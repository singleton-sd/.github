// Replays lib-publish's tag job and release-version's push job, step by step
// from the workflow YAML, against a local bare "origin" (.github#325). Both
// jobs only run for real on a release, so this is what shows the caller/
// checkout, the working directories, the git commands, core.hooksPath and
// the branch and tag push still line up.
//
// Each `run:` step runs as written, with its env and working-directory.
// `uses:` steps are emulated: actions/checkout clones the local origin (or
// copies this repository's scripts and actions for the shared tooling), release-app-token returns a
// dummy token, setup-node and the never-run nested pins are skipped, and the
// release bundle is put where download-artifact would put it.
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadYaml } from "./lint-contract.mjs";
import { runnerCommands } from "./workflow-command.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const GIT_ENV = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
const pkg = (version) =>
  `${JSON.stringify({ name: "@singleton-sd/fixture", version }, null, 2)}\n`;
// The subject release-version-push.mjs requires; built so this file never
// holds the CI-skip marker itself.
const RELEASE_SUBJECT = (tag) =>
  `chore(release): ${tag} ${["[skip", "ci]"].join(" ")}`;

function loadJob(file, name) {
  const wf = loadYaml(
    readFileSync(join(ROOT, ".github/workflows", file), "utf8"),
  );
  return wf.jobs[name];
}

// A caller repository on a bare origin. Its commit carries the files a
// hostile commit on main could plant for tools that start in the workspace.
function callerOrigin(dir, extra = (seed) => {}) {
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  git(dir, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(dir, "clone", "--quiet", origin, seed);
  git(seed, "checkout", "--quiet", "-b", "main");
  writeFileSync(join(seed, "package.json"), pkg("0.1.0"));
  writeFileSync(join(seed, "CHANGELOG.md"), "# Changelog\n");
  writeFileSync(join(seed, ".yarnrc"), 'yarn-path "./marker.js"\n');
  writeFileSync(
    join(seed, "json.py"),
    "raise SystemExit('planted json.py ran')\n",
  );
  extra(seed);
  git(seed, "add", "-A");
  git(seed, "commit", "--quiet", "-m", "fix: thing");
  git(seed, "push", "--quiet", "origin", "main");
  return { origin, seed, sourceSha: git(seed, "rev-parse", "HEAD") };
}

function replay({ job, ws, runnerTemp, origin, exprs }) {
  const bin = join(runnerTemp, "bin");
  mkdirSync(bin, { recursive: true });
  // gh: no release exists yet; creating one is recorded.
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh\nif [ "$1 $2" = "release view" ]; then exit 1; fi\necho "$@" >> "${runnerTemp}/gh.log"\n`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  const home = join(runnerTemp, "home");
  mkdirSync(home, { recursive: true });
  const marker = join(runnerTemp, "hook-ran");
  const outputs = {};
  const evalExpr = (raw) => {
    const key = raw.trim();
    const m = /^steps\.([\w-]+)\.outputs\.([\w-]+)$/.exec(key);
    if (m) return outputs[m[1]]?.[m[2]] ?? "";
    if (!(key in exprs)) throw new Error(`replay: no value for \${{ ${key} }}`);
    return exprs[key];
  };
  const sub = (v) =>
    String(v).replace(/\$\{\{([^}]*)\}\}/g, (_, e) => evalExpr(e));
  const log = [];

  for (const step of job.steps) {
    const cond = String(step.if ?? "");
    if (/github\.run_attempt == 0/.test(cond)) continue;
    const uses = String(step.uses ?? "");
    const w = Object.fromEntries(
      Object.entries(step.with ?? {}).map(([k, v]) => [k, sub(v)]),
    );
    if (uses.startsWith("actions/checkout@")) {
      const dest = join(ws, w.path ?? "");
      if (w.repository) {
        // A copy, not a link: the scripts' "run as main" check compares
        // real paths.
        for (const sub of ["scripts", "actions"])
          cpSync(join(ROOT, sub), join(dest, sub), { recursive: true });
      } else {
        mkdirSync(dest, { recursive: true });
        git(dest, "clone", "--quiet", origin, ".");
        git(dest, "checkout", "--quiet", "--detach", w.ref);
        // Hooks a reused workspace could hold: core.hooksPath must skip them.
        for (const hook of [
          "pre-commit",
          "pre-push",
          "reference-transaction",
        ]) {
          writeFileSync(
            join(dest, ".git/hooks", hook),
            `#!/bin/sh\necho ${hook} >> "${marker}"\n`,
          );
          chmodSync(join(dest, ".git/hooks", hook), 0o755);
        }
      }
      log.push(`checkout ${w.path ?? "."}`);
    } else if (uses.startsWith("actions/setup-node@")) {
      // setup-node's own package-manager cache would run npm or pnpm at the
      // workspace root; yarn --version still runs, so Yarn's path is off.
      assert.equal(
        w["package-manager-cache"],
        "false",
        `${step.name}: package-manager-cache: false`,
      );
      assert.equal(
        step.env?.YARN_IGNORE_PATH,
        "1",
        `${step.name}: YARN_IGNORE_PATH "1"`,
      );
      log.push("skip setup-node");
    } else if (uses.startsWith("actions/download-artifact@")) {
      log.push(`skip ${uses.split("@")[0]}`);
    } else if (uses.includes("/actions/release-app-token")) {
      outputs[step.id] = {
        token: "fixture-token",
        "app-slug": "singleton-release",
        source: "fixture",
      };
      log.push("token");
    } else if (step.run) {
      assert.doesNotMatch(
        step.run,
        /\$\{\{/,
        `${step.name}: no expressions inside run`,
      );
      const out = join(runnerTemp, `out-${log.length}`);
      writeFileSync(out, "");
      const env = {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        GITHUB_WORKSPACE: ws,
        RUNNER_TEMP: runnerTemp,
        GITHUB_OUTPUT: out,
        GITHUB_STEP_SUMMARY: join(runnerTemp, "summary.md"),
        GITHUB_REF: "refs/heads/main",
        GITHUB_REPOSITORY: "singleton-sd/fixture",
        GITHUB_SERVER_URL: "https://github.com",
        ...Object.fromEntries(
          Object.entries(step.env ?? {}).map(([k, v]) => [k, sub(v)]),
        ),
      };
      const cwd = step["working-directory"]
        ? join(ws, sub(step["working-directory"]))
        : ws;
      const r = spawnSync(
        "bash",
        ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run],
        {
          cwd,
          env,
          encoding: "utf8",
        },
      );
      if (r.status !== 0 && !/always\(\)/.test(cond)) {
        throw new Error(
          `step "${step.name}" exited ${r.status}\n${r.stdout}\n${r.stderr}`,
        );
      }
      if (step.id) {
        outputs[step.id] = Object.fromEntries(
          readFileSync(out, "utf8")
            .split("\n")
            .filter((l) => /^[\w-]+=/.test(l))
            .map((l) => [
              l.slice(0, l.indexOf("=")),
              l.slice(l.indexOf("=") + 1),
            ]),
        );
      }
      if (process.env.REPLAY_DEBUG)
        console.error(`== ${step.name}\n${r.stdout}${r.stderr}`);
      log.push(`run ${step.name}`);
    } else {
      throw new Error(`replay: no emulation for ${uses}`);
    }
  }
  return { outputs, log, hookRan: existsSync(marker) };
}

// A reused self-hosted workspace: an older version's root checkout is still
// there, with a package manager pinned and an auth header in .git/config.
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "token-replay-"));
  const ws = join(dir, "ws");
  const runnerTemp = join(dir, "temp");
  mkdirSync(runnerTemp);
  mkdirSync(join(ws, ".git"), { recursive: true });
  writeFileSync(join(ws, "package.json"), '{"packageManager":"pnpm@10.0.0"}\n');
  writeFileSync(join(ws, ".yarnrc"), 'yarn-path "./marker.js"\n');
  writeFileSync(
    join(ws, ".git/config"),
    '[http "https://github.com/"]\n\textraheader = AUTHORIZATION: basic stale\n',
  );
  return { dir, ws, runnerTemp };
}

// plan's working_directory output for an input, computed on plan's runner
// the way plan's Validate inputs step does (.github#345).
function planWorkingDirectory(ws, input) {
  const r = spawnSync(
    "bash",
    [
      "-c",
      'source "$1" && check_workspace_path working_directory "$2" "$3" && workspace_relative_path "$2" "$3"',
      "_",
      join(ROOT, "scripts/workspace-path.sh"),
      input,
      ws,
    ],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

// working_directory: relative, the workspace's absolute path, and that path
// spelled through a symlink. Plan turns each into a relative path, so tag
// on another runner (its own workspace) joins it to caller/ (.github#345).
for (const form of ["relative", "absolute", "symlink"])
  test(`lib-publish tag: bump commit and tag reach origin from caller/ (${form} working_directory)`, () => {
    const { dir, ws, runnerTemp } = workspace();
    const { origin, sourceSha } = callerOrigin(dir);
    const link = join(dir, "ws-link");
    symlinkSync(ws, link);
    const workingDirectory = planWorkingDirectory(
      ws,
      { relative: ".", absolute: ws, symlink: `${link}/` }[form],
    );
    assert.equal(workingDirectory, ".");
    const { outputs, log, hookRan } = replay({
      job: loadJob("lib-publish.yml", "tag"),
      ws,
      runnerTemp,
      origin,
      exprs: {
        "needs.plan.outputs.source_sha": sourceSha,
        "needs.plan.outputs.version": "0.2.0",
        "needs.plan.outputs.tag": "v0.2.0",
        "needs.plan.outputs.needs_bump_commit": "true",
        "needs.plan.outputs.working_directory": workingDirectory,
        "inputs.packages": ".",
        "inputs.tag_prefix": "v",
        "job.workflow_repository": "singleton-sd/.github",
        "job.workflow_sha": "0".repeat(40),
        "github.workflow_ref":
          "singleton-sd/fixture/.github/workflows/release.yml@refs/heads/main",
      },
    });
    assert.ok(log.includes("checkout caller"), log.join("\n"));
    assert.deepEqual(readdirSync(ws).sort(), [
      ".github-workflows-src",
      "caller",
    ]);
    const tagged = git(origin, "rev-parse", "v0.2.0^{commit}");
    assert.equal(git(origin, "rev-parse", "refs/heads/main"), tagged);
    assert.equal(git(origin, "rev-parse", `${tagged}^`), sourceSha);
    assert.equal(
      git(origin, "log", "-1", "--format=%s", tagged),
      "chore(release): v0.2.0",
    );
    assert.equal(
      git(origin, "log", "-1", "--format=%an", tagged),
      "singleton-release[bot]",
    );
    assert.equal(outputs.tag.release_sha, tagged);
    assert.equal(hookRan, false, "a hook in caller/.git/hooks ran");
    assert.equal(
      spawnSync("git", [
        "-C",
        join(ws, "caller"),
        "config",
        "--local",
        "--get-all",
        "http.https://github.com/.extraheader",
      ]).status,
      1,
      "no auth header left in caller/.git/config",
    );
  });

// tag checks plan's path against caller/ itself: a symlink in the caller's
// commit can't lead out of it, and an absolute path (another runner's
// workspace) is refused (.github#345). Nothing reaches origin.
for (const workingDirectory of ["out", "out/x", "/etc", "..", ""])
  test(`lib-publish tag: working_directory ${JSON.stringify(workingDirectory)} outside caller/ is refused`, () => {
    const { dir, ws, runnerTemp } = workspace();
    const { origin, sourceSha } = callerOrigin(dir, (seed) =>
      symlinkSync("..", join(seed, "out")),
    );
    assert.throws(
      () =>
        replay({
          job: loadJob("lib-publish.yml", "tag"),
          ws,
          runnerTemp,
          origin,
          exprs: {
            "needs.plan.outputs.source_sha": sourceSha,
            "needs.plan.outputs.version": "0.2.0",
            "needs.plan.outputs.tag": "v0.2.0",
            "needs.plan.outputs.needs_bump_commit": "true",
            "needs.plan.outputs.working_directory": workingDirectory,
            "inputs.packages": ".",
            "inputs.tag_prefix": "v",
            "job.workflow_repository": "singleton-sd/.github",
            "job.workflow_sha": "0".repeat(40),
            "github.workflow_ref":
              "singleton-sd/fixture/.github/workflows/release.yml@refs/heads/main",
          },
        }),
      /Commit, tag and push[\s\S]*working_directory is not inside the caller checkout/,
    );
    assert.equal(git(origin, "tag", "--list"), "");
    assert.equal(git(origin, "rev-parse", "refs/heads/main"), sourceSha);
  });

test("plan's working_directory output is relative for every accepted form", () => {
  const { dir, ws } = workspace();
  mkdirSync(join(ws, "packages/a"), { recursive: true });
  symlinkSync("packages/a", join(ws, "alias"));
  const link = join(dir, "ws-link");
  symlinkSync(ws, link);
  for (const [input, want] of [
    [".", "."],
    ["packages/a/", "packages/a"],
    ["./packages/../packages/a", "packages/a"],
    [ws, "."],
    [join(ws, "packages/a"), "packages/a"],
    [join(link, "packages/a"), "packages/a"],
    [realpathSync(ws), "."],
    ["alias", "packages/a"],
  ])
    assert.equal(planWorkingDirectory(ws, input), want, input);
  // A ".." over a symlink: plan's own (logical) cd decides the folder;
  // one outside the workspace is refused.
  assert.equal(planWorkingDirectory(ws, "alias/.."), ".");
  // No logical alias/../x: bash's cd falls back to the physical path.
  mkdirSync(join(ws, "packages/x"));
  assert.equal(planWorkingDirectory(ws, "alias/../x"), "packages/x");
  const cd = spawnSync(
    "bash",
    ["-c", 'cd "$1" && cd "$2" && pwd -P', "_", ws, "alias/../x"],
    { encoding: "utf8" },
  );
  assert.equal(cd.stdout.trim(), join(realpathSync(ws), "packages/x"));
  const r = spawnSync(
    "bash",
    [
      "-c",
      'source "$1" && workspace_relative_path "$2" "$3"',
      "_",
      join(ROOT, "scripts/workspace-path.sh"),
      "alias/../..",
      ws,
    ],
    { encoding: "utf8" },
  );
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /not inside the workspace/);
});

// GITHUB_WORKSPACE reached through a symlink: the clearing step still empties it.
test("release-version push: release commit and tag reach origin from caller/", () => {
  const { dir, ws: realWs, runnerTemp } = workspace();
  const ws = join(dir, "ws-via-link");
  symlinkSync(realWs, ws);
  const { origin, seed, sourceSha } = callerOrigin(dir);
  writeFileSync(join(seed, "package.json"), pkg("0.1.1"));
  writeFileSync(
    join(seed, "CHANGELOG.md"),
    "# Changelog\n\n## 0.1.1\n\n- thing\n",
  );
  git(seed, "add", "-A");
  git(seed, "commit", "--quiet", "-m", RELEASE_SUBJECT("v0.1.1"));
  const releaseSha = git(seed, "rev-parse", "HEAD");
  git(seed, "tag", "v0.1.1");
  const plan = join(runnerTemp, "release-version-plan");
  mkdirSync(plan);
  git(
    seed,
    "bundle",
    "create",
    "--quiet",
    join(plan, "release.bundle"),
    "refs/heads/main",
    "refs/tags/v0.1.1",
    `^${sourceSha}`,
  );
  writeFileSync(join(plan, "notes.md"), "- thing\n");

  const { outputs, log, hookRan } = replay({
    job: loadJob("release-version.yml", "push"),
    ws,
    runnerTemp,
    origin,
    exprs: {
      "needs.plan.outputs.source_sha": sourceSha,
      "needs.plan.outputs.release_sha": releaseSha,
      "needs.plan.outputs.version": "0.1.1",
      "needs.plan.outputs.tag": "v0.1.1",
      "needs.plan.outputs.artifact": "release-version-plan",
      "inputs.tag_prefix": "v",
      "inputs.working_directory": ".",
      "inputs.bump_package_json": "true",
      "github.event.repository.default_branch || 'main'": "main",
      "runner.temp": runnerTemp,
      "job.workflow_repository": "singleton-sd/.github",
      "job.workflow_sha": "0".repeat(40),
      "github.workflow_ref":
        "singleton-sd/fixture/.github/workflows/release.yml@refs/heads/main",
    },
  });
  assert.ok(log.includes("checkout caller"), log.join("\n"));
  assert.deepEqual(readdirSync(ws).sort(), [".github-workflows-src", "caller"]);
  assert.equal(git(origin, "rev-parse", "refs/heads/main"), releaseSha);
  assert.equal(git(origin, "rev-parse", "refs/tags/v0.1.1"), releaseSha);
  assert.equal(outputs.push.pushed, "true");
  assert.equal(hookRan, false, "a hook in caller/.git/hooks ran");
  assert.match(
    readFileSync(join(runnerTemp, "gh.log"), "utf8"),
    /^release create .* -- v0\.1\.1$/m,
  );
});

// lib-publish publish: if lib-publish-verify prints nothing (it didn't run,
// for example), the step fails instead of publishing nothing and passing
// (.github#334). Runs the step as written with stub node and npm.
test("lib-publish publish: no verified tarballs fails the step", () => {
  const job = loadJob("lib-publish.yml", "publish");
  const step = job.steps.find((s) => s.name === "Publish to GitHub Packages");
  const { dir, runnerTemp } = workspace();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const [tool, body] of [
    ["node", "exit 0"], // verify "ran" and printed nothing
    ["npm", `echo "$@" >> "${join(dir, "npm.log")}"`],
  ]) {
    writeFileSync(join(bin, tool), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  const r = spawnSync(
    "bash",
    ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run],
    {
      cwd: dir,
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_WORKSPACE: dir,
        RUNNER_TEMP: runnerTemp,
        HOME: dir,
      },
      encoding: "utf8",
    },
  );
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /printed no tarballs/);
  assert.equal(existsSync(join(dir, "npm.log")), false, "npm ran");
});

// plan's real "Validate inputs" step (.github#368): one output line, and
// no value plan's own cd would read as an option.
function validateInputs(ws, input) {
  const step = loadJob("lib-publish.yml", "plan").steps.find(
    (s) => s.id === "inputs",
  );
  symlinkSync(ROOT, join(ws, ".github-workflows-src"));
  const out = join(ws, "..", "output");
  writeFileSync(out, "");
  const r = spawnSync("bash", ["-c", step.run], {
    cwd: ws,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GITHUB_WORKSPACE: ws,
      GITHUB_OUTPUT: out,
      WORKING_DIRECTORY: input,
      BUILD_SCRIPT: "",
      TEST_SCRIPT: "",
    },
  });
  rmSync(join(ws, ".github-workflows-src"));
  return {
    status: r.status,
    stderr: r.stderr,
    output: readFileSync(out, "utf8"),
  };
}

test("plan's Validate inputs writes one line and refuses option-like or multi-line folders", () => {
  const dir = mkdtempSync(join(tmpdir(), "lib-publish-inputs-"));
  const ws = join(dir, "ws");
  mkdirSync(join(ws, "packages/a"), { recursive: true });
  try {
    let r = validateInputs(ws, "packages/a");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.output, "working_directory=packages/a\n");
    for (const input of ["-P", "-", "-L"]) {
      r = validateInputs(ws, input);
      assert.notEqual(r.status, 0, input);
      assert.match(r.stderr, /must not start with '-'/, input);
    }
    // A leading '-' with a newline: refused by the character check first,
    // so the input is never quoted into a workflow command.
    r = validateInputs(ws, "-x\n::warning title=injected::hello");
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /may only contain/);
    assert.doesNotMatch(r.stderr, /injected/);
    // A symlink whose target folder name holds a newline: the resolved path
    // is checked too, so no second output line (.github#368).
    mkdirSync(join(ws, "evil\nworking_directory=", "etc"), { recursive: true });
    symlinkSync("evil\nworking_directory=", join(ws, "nl"));
    r = validateInputs(ws, "nl");
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /may only contain/);
    assert.equal(r.output, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// lib-publish publish (.github#387): npm publish prints caller manifest
// values (a warning quotes `bin`), so it runs with workflow commands stopped;
// and the registry's integrity is echoed only if it is one. Runs the step as
// written, with a stub verify and a stub npm.
function publishStep(npmBody, tweak = () => {}) {
  const job = loadJob("lib-publish.yml", "publish");
  const step = job.steps.find((s) => s.name === "Publish to GitHub Packages");
  const { dir, runnerTemp } = workspace();
  const src = join(dir, ".github-workflows-src", "scripts");
  mkdirSync(src, { recursive: true });
  for (const name of ["commands-stopped.mjs", "workflow-command.mjs", "run-directly.mjs"]) {
    symlinkSync(join(ROOT, "scripts", name), join(src, name));
  }
  writeFileSync(
    join(src, "lib-publish-verify.mjs"),
    "process.stdout.write('/t/a.tgz\\t@singleton-sd/a@1.0.0\\tsha512-AAAA\\n');\n",
  );
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "npm"), `#!/bin/sh\n${npmBody}\n`);
  chmodSync(join(bin, "npm"), 0o755);
  tweak(src);
  const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
    cwd: dir,
    env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_WORKSPACE: dir, RUNNER_TEMP: runnerTemp, HOME: dir },
    encoding: "utf8",
  });
  return { ...r, runnerTemp };
}

test("lib-publish publish: npm publish output runs no workflow command", () => {
  const r = publishStep(
    [
      'case "$1" in view) exit 1;; esac',
      'echo "npm warn package-json No bin file found at ##[warning]pwned" >&2',
      'echo "::error::spoofed"',
      'printf "x\\r::warning::cr\\n"',
      // tsc problem-matcher shape: matchers read lines even while stopped.
      'echo "npm warn package-json No bin file found at x(1,1): error TS1: forged"',
    ].join("\n"),
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const MATCHERS = ["remove-matcher", "remove-matcher", "remove-matcher"];
  assert.deepEqual(runnerCommands(r.stdout), [...MATCHERS, "stop-commands", "resume"], r.stdout);
  for (const owner of ["tsc", "eslint-stylish", "eslint-compact"]) {
    assert.ok(r.stdout.includes(`::remove-matcher owner=${owner}::\n`), owner);
  }
  assert.ok(r.stdout.indexOf("remove-matcher") < r.stdout.indexOf("forged"), "matchers removed before npm runs");
  assert.deepEqual(runnerCommands(r.stderr), [], r.stderr);
  assert.match(r.stdout, /pwned/, "npm's output is still shown");
});

test("lib-publish publish: a failed npm publish resumes commands, then errors", () => {
  const r = publishStep('case "$1" in view) exit 1;; esac\necho "##[error]fake"\nexit 2');
  assert.equal(r.status, 1);
  assert.deepEqual(runnerCommands(r.stdout).slice(3), ["stop-commands", "resume", "error"], r.stdout);
  assert.match(r.stdout, /::error::npm publish failed for @singleton-sd\/a@1\.0\.0/);
});

test("lib-publish publish: a wrapper that exits 0 without running npm fails the step", () => {
  const r = publishStep('case "$1" in view) exit 1;; esac', (src) => {
    rmSync(join(src, "commands-stopped.mjs"));
    writeFileSync(join(src, "commands-stopped.mjs"), "// does nothing\n");
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /::error::npm publish did not run for @singleton-sd\/a@1\.0\.0/);
  assert.doesNotMatch(readFileSync(join(r.runnerTemp, "published.md"), { encoding: "utf8", flag: "a+" }), /published/);
});

test("lib-publish publish: a registry integrity that isn't one is not echoed", () => {
  const r = publishStep('case "$1" in view) printf "sha512-x\\n::warning::injected";; *) exit 9;; esac');
  assert.equal(r.status, 1);
  assert.deepEqual(runnerCommands(r.stdout + r.stderr).slice(3), ["error"], r.stdout);
  assert.match(r.stdout, /other contents \(an unexpected value, this run packed sha512-AAAA\)/);
  const plain = publishStep('case "$1" in view) echo "sha512-BBBB==";; *) exit 9;; esac');
  assert.match(plain.stdout, /other contents \(sha512-BBBB==, this run packed/);
});

// self-test token-write-probe (.github#279): a Dependabot PR's token takes
// the job's contents: write, so it must expect 422; only a fork PR expects
// 403. Runs the step with a stub probe script that prints what it was asked.
function probeExpect(env) {
  const job = loadJob("self-test.yml", "token-write-probe");
  const step = job.steps.find((s) => s.run && s.run.includes("token-write-probe.sh"));
  const { dir } = workspace();
  mkdirSync(join(dir, "scripts"));
  writeFileSync(join(dir, "scripts", "token-write-probe.sh"), 'echo "expect=$1"\n');
  const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
    cwd: dir,
    env: { PATH: process.env.PATH, GITHUB_REPOSITORY: "singleton-sd/.github", ...env },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test("self-test token-write-probe: Dependabot expects a write token, a fork PR a read one", () => {
  const pr = { GITHUB_EVENT_NAME: "pull_request", HEAD_REPO: "singleton-sd/.github" };
  assert.equal(probeExpect({ ...pr, GITHUB_ACTOR: "dependabot[bot]" }), "expect=422");
  assert.equal(probeExpect({ ...pr, GITHUB_ACTOR: "someone" }), "expect=422");
  assert.equal(probeExpect({ ...pr, GITHUB_ACTOR: "someone", HEAD_REPO: "fork/.github" }), "expect=403");
  assert.equal(probeExpect({ GITHUB_EVENT_NAME: "push", GITHUB_ACTOR: "dependabot[bot]" }), "expect=422");
  // A deleted head repository leaves HEAD_REPO empty: fail closed (403).
  assert.equal(probeExpect({ GITHUB_EVENT_NAME: "pull_request", HEAD_REPO: "", GITHUB_ACTOR: "someone" }), "expect=403");
});

// self-test release-oidc-subject (.github#401): a Dependabot run with an OIDC
// token and the release variables is probed like any other; only Dependabot
// may skip without them. Runs the step with a stub probe that prints what it
// was asked, or with the real probe (real: true) to see it refuse.
function oidcSubject(env, { real = false } = {}) {
  const job = loadJob("self-test.yml", "release-oidc-subject");
  const step = job.steps.find((s) => s.run && s.run.includes("release-oidc-probe.sh"));
  const { dir } = workspace();
  mkdirSync(join(dir, "scripts"));
  if (real) {
    symlinkSync(join(ROOT, "scripts", "release-oidc-probe.sh"), join(dir, "scripts", "release-oidc-probe.sh"));
  } else {
    writeFileSync(join(dir, "scripts", "release-oidc-probe.sh"), 'echo "probe=$1"\n');
  }
  return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      GITHUB_REPOSITORY: "singleton-sd/.github",
      AZURE_RELEASE_CLIENT_ID: "",
      AZURE_TENANT_ID: "",
      ...env,
    },
    encoding: "utf8",
  });
}

test("self-test release-oidc-subject: Dependabot runs are probed; only Dependabot may skip", () => {
  const ready = {
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.invalid/?x=1",
    AZURE_RELEASE_CLIENT_ID: "00000000-0000-0000-0000-000000000001",
    AZURE_TENANT_ID: "00000000-0000-0000-0000-000000000002",
  };
  const pr = { GITHUB_EVENT_NAME: "pull_request", HEAD_REPO: "singleton-sd/.github", GITHUB_REF: "refs/pull/1/merge" };
  const main = { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" };
  const out = (env) => {
    const r = oidcSubject(env);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  assert.equal(out({ ...pr, ...ready, GITHUB_ACTOR: "dependabot[bot]" }), "probe=reject");
  assert.equal(out({ ...pr, ...ready, GITHUB_ACTOR: "someone" }), "probe=reject");
  assert.equal(out({ ...main, ...ready, GITHUB_ACTOR: "dependabot[bot]" }), "probe=accept");
  const skipped = (names) =>
    `::warning::This Dependabot run is missing: ${names}; the OIDC subject was not checked (.github#401).`;
  const named = { ACTIONS_ID_TOKEN_REQUEST_URL: "OIDC-token", AZURE_RELEASE_CLIENT_ID: "AZURE_RELEASE_CLIENT_ID", AZURE_TENANT_ID: "AZURE_TENANT_ID" };
  for (const [drop, name] of Object.entries(named)) {
    assert.equal(out({ ...pr, ...ready, [drop]: "", GITHUB_ACTOR: "dependabot[bot]" }), skipped(name), drop);
  }
  assert.equal(
    out({ ...main, GITHUB_ACTOR: "dependabot[bot]" }),
    skipped("OIDC-token AZURE_RELEASE_CLIENT_ID AZURE_TENANT_ID"),
  );
  assert.equal(out({ ...pr, ...ready, HEAD_REPO: "fork/.github" }), "Fork PR: no OIDC token; skipping.");
  assert.equal(out({ ...pr, HEAD_REPO: "" }), "Fork PR: no OIDC token; skipping.");
});

test("self-test release-oidc-subject: anyone else without a token fails in the real probe", () => {
  const vars = {
    AZURE_RELEASE_CLIENT_ID: "00000000-0000-0000-0000-000000000001",
    AZURE_TENANT_ID: "00000000-0000-0000-0000-000000000002",
  };
  for (const env of [
    { GITHUB_EVENT_NAME: "pull_request", HEAD_REPO: "singleton-sd/.github", GITHUB_ACTOR: "someone", ...vars },
    { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", GITHUB_ACTOR: "someone", ...vars },
  ]) {
    const r = oidcSubject(env, { real: true });
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /::error::ACTIONS_ID_TOKEN_REQUEST_URL is empty/);
  }
  const noVars = oidcSubject(
    { GITHUB_EVENT_NAME: "pull_request", HEAD_REPO: "singleton-sd/.github", GITHUB_ACTOR: "someone", ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.invalid/?x=1" },
    { real: true },
  );
  assert.equal(noVars.status, 1);
  assert.match(noVars.stderr, /::error::AZURE_RELEASE_CLIENT_ID must be a GUID/);
});

// self-test pages-deploy-app-live (.github#404): every push to main runs the
// live deploy, whoever the actor, and the check refuses a dry run there.
test("self-test pages live deploy: no push to main may run dry, Dependabot's included", () => {
  const site = loadJob("self-test.yml", "pages-deploy-app-live-site");
  const mode = site.steps.find((s) => s.id === "mode");
  assert.equal(mode.env.DRY_RUN, "${{ github.event_name != 'push' || github.ref != 'refs/heads/main' }}");
  assert.doesNotMatch(JSON.stringify(site), /dependabot/i);
  const check = loadJob("self-test.yml", "pages-deploy-app-live-check");
  const step = check.steps.find((s) => s.run && s.run.includes("smoke-live.mjs"));
  const { dir } = workspace();
  const run = (env) =>
    spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
      cwd: dir,
      env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: join(dir, "summary.md"), GITHUB_SHA: "abc", ...env },
      encoding: "utf8",
    });
  const main = { DRY_RUN: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" };
  for (const actor of ["dependabot[bot]", "someone"]) {
    const r = run({ ...main, GITHUB_ACTOR: actor });
    assert.equal(r.status, 1, actor);
    assert.match(r.stdout, /::error::A push to main ran the live deploy dry/);
  }
  const pr = run({ DRY_RUN: "true", GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/1/merge", GITHUB_ACTOR: "dependabot[bot]" });
  assert.equal(pr.status, 0, pr.stderr);
  assert.match(pr.stdout, /^OK pull_request on refs\/pull\/1\/merge: dry run/);
});

// assets-publish npm (.github#395): npm publish prints the caller's manifest
// values and file names, so it runs with workflow commands stopped and
// setup-node's matchers removed. Runs the step as written with a stub npm
// that passes the Trusted Publishing preflight.
function trustedPublishStep(publishBody, tweak = () => {}) {
  const job = loadJob("assets-publish.yml", "npm");
  const step = job.steps.find((s) => s.name === "Publish with Trusted Publishing");
  const { dir, runnerTemp } = workspace();
  const src = join(dir, ".github-workflows-src", "scripts");
  mkdirSync(src, { recursive: true });
  for (const name of ["commands-stopped.mjs", "workflow-command.mjs", "run-directly.mjs", "npm-backport-tag.sh"]) {
    symlinkSync(join(ROOT, "scripts", name), join(src, name));
  }
  const tarball = join(runnerTemp, "a.tgz");
  writeFileSync(tarball, "x");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "npm"),
    [
      "#!/bin/sh",
      'case "$1" in',
      "  --version) echo 11.6.0;;",
      '  config) case "$3" in registry) echo https://registry.npmjs.org/;; *) echo /nonexistent/npmrc;; esac;;',
      '  view) [ "$3" = dist-tags.latest ] && echo "npm error code E404" >&2; exit 1;;',
      `  publish) ${publishBody};;`,
      "  *) exit 9;;",
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(join(bin, "npm"), 0o755);
  tweak(src);
  const output = join(dir, "output");
  const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
    cwd: runnerTemp,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_WORKSPACE: dir,
      RUNNER_TEMP: runnerTemp,
      HOME: dir,
      GITHUB_OUTPUT: output,
      NAME: "@singleton-sd/a",
      VERSION: "1.0.0",
      TARBALL: tarball,
    },
    encoding: "utf8",
  });
  return { ...r, published: readFileSync(output, { encoding: "utf8", flag: "a+" }) };
}

const NPM_MATCHERS = ["remove-matcher", "remove-matcher", "remove-matcher"];

test("assets-publish npm: npm publish output runs no workflow command", () => {
  const r = trustedPublishStep(
    [
      'echo "npm warn package-json No bin file found at ##[warning]pwned" >&2',
      'echo "::error::spoofed"',
      'printf "x\\r::warning::cr\\n"',
      'echo "npm notice x(1,1): error TS1: forged"',
    ].join("; "),
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(runnerCommands(r.stdout), [...NPM_MATCHERS, "stop-commands", "resume"], r.stdout);
  assert.ok(r.stdout.indexOf("remove-matcher") < r.stdout.indexOf("forged"), "matchers removed before npm runs");
  assert.deepEqual(runnerCommands(r.stderr), [], r.stderr);
  assert.match(r.stdout, /pwned/, "npm's output is still shown");
  assert.match(r.published, /^published=true$/m);
});

test("assets-publish npm: a failed npm publish resumes commands, then errors", () => {
  const r = trustedPublishStep('echo "##[error]fake"; exit 2');
  assert.equal(r.status, 1);
  // The error follows the resume on the same stream, so the runner reads
  // it with commands live.
  assert.deepEqual(runnerCommands(r.stdout), [...NPM_MATCHERS, "stop-commands", "resume", "error"], r.stdout);
  assert.match(r.stdout, /^::error::npm publish failed for @singleton-sd\/a@1\.0\.0/m);
  assert.deepEqual(runnerCommands(r.stderr), [], r.stderr);
  assert.doesNotMatch(r.published, /published=true/);
});

test("assets-publish npm: a wrapper that exits 0 without running npm fails the step", () => {
  const r = trustedPublishStep("exit 0", (src) => {
    rmSync(join(src, "commands-stopped.mjs"));
    writeFileSync(join(src, "commands-stopped.mjs"), "// does nothing\n");
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^::error::npm publish did not run for @singleton-sd\/a@1\.0\.0/m);
  assert.deepEqual(runnerCommands(r.stderr), [], r.stderr);
  assert.doesNotMatch(r.published, /published=true/);
});
