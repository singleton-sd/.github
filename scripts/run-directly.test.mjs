// The release scripts run when invoked directly, also through a symlinked
// path such as a symlinked runner workspace (.github#334). Before, their
// "run as main" check compared path.resolve(argv[1]) with the real path, so
// through a symlink they exited 0 without doing anything.
import { spawnSync } from "node:child_process";
import { mkdtempSync, symlinkSync } from "node:fs";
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
      // Not running at all would exit 0 with nothing on stderr.
      assert.notEqual(r.stderr.trim(), "", `${path}: nothing on stderr`);
    }
  });
}
