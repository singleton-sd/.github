// The release scripts run when invoked directly, also through a symlinked
// path such as a symlinked runner workspace (.github#334). Before, their
// "run as main" check compared path.resolve(argv[1]) with the real path, so
// through a symlink they exited 0 without doing anything.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";

const SCRIPTS = dirname(fileURLToPath(import.meta.url));

for (const script of [
  "lib-release.mjs",
  "release-version-push.mjs",
  "lib-publish-verify.mjs",
  "assets-publish.mjs",
  "commands-stopped.mjs",
  "verify-artifacts.mjs",
  "git-data.mjs",
  "npm-publish.mjs",
]) {
  test(`${script} runs through a symlinked path`, () => {
    const link = join(mkdtempSync(join(tmpdir(), "run-directly-")), "scripts");
    symlinkSync(SCRIPTS, link);
    for (const path of [join(SCRIPTS, script), join(link, script)]) {
      const r = spawnSync(process.execPath, [path, "no-such-command"], {
        encoding: "utf8",
      });
      assert.equal(
        r.status,
        1,
        `${path}: exit ${r.status}\n${r.stdout}${r.stderr}`,
      );
      // The script ran: it refuses the bad argument or the missing inputs.
      // Not running at all would exit 0 with no output.
      assert.notEqual((r.stdout + r.stderr).trim(), "", `${path}: no output`);
    }
  });
}

// The other scripts exit 1 or 2 here, so a start through a link is compared
// with a direct one (.github#506). They run in an empty folder with no
// environment, and none of them writes anything with this argument.
for (const script of [
  "autofix-patch-check.mjs",
  "autofix-plan.mjs",
  "changelog-fold.mjs",
  "check-caller-contract.mjs",
  "check-compile-cache.mjs",
  "check-pnpm-tmpdir.mjs",
  "check-node-setup.mjs",
  "check-runner-policy.mjs",
  "gitleaks-log-opts.mjs",
  "lint-contract.mjs",
  "pages-deploy-app-plan.mjs",
  "pages-env-apply.mjs",
  "pages-visual.mjs",
  "pages-visual-images.mjs",
  "summarize-actionlint.mjs",
  "summarize-gitleaks.mjs",
]) {
  test(`${script} does the same through a symlinked path`, () => {
    const dir = mkdtempSync(join(tmpdir(), "run-directly-"));
    const cwd = mkdtempSync(join(tmpdir(), "run-directly-cwd-"));
    symlinkSync(SCRIPTS, join(dir, "scripts"));
    const [direct, linked] = [SCRIPTS, join(dir, "scripts")].map((folder) => {
      const r = spawnSync(process.execPath, [join(folder, script), "no-such-command"], {
        cwd,
        encoding: "utf8",
        env: { PATH: process.env.PATH },
      });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    });
    assert.ok(direct.status > 0, `exit ${direct.status}`);
    assert.notEqual((direct.stdout + direct.stderr).trim(), "", "no output");
    assert.deepEqual(linked, direct);
  });
}

// Their content is pinned in id-token-jobs.py, so they change together with it
// (.github#509).
const NOT_YET = ["scripts/app-config-apply.mjs", "scripts/lib-publish-storybook-latest.mjs"];

test("a script finds out whether it was started with runDirectly only (.github#506)", () => {
  const root = join(SCRIPTS, "..");
  const files = spawnSync("git", ["ls-files", "-z", "--", "*.mjs", "*.js", "*.cjs"], { cwd: root, encoding: "utf8" })
    .stdout.split("\0")
    .filter((f) => f && !/(^|\/)(tests?|node_modules)\/|\.test\.[cm]?js$/.test(f) && f !== "scripts/run-directly.mjs");
  assert.ok(files.includes("scripts/lint-contract.mjs") && files.includes("release/semantic/run.mjs"), files.join("\n"));
  const own = files.filter((f) => /process\.argv((\?\.)?\[\s*1\s*\]|\??\.at\(\s*1\s*\))/.test(readFileSync(join(root, f), "utf8")));
  assert.deepEqual(
    own,
    NOT_YET,
    "use runDirectly(import.meta.url) from scripts/run-directly.mjs: comparing process.argv[1] yourself does nothing through a symlink",
  );
});
