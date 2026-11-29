#!/usr/bin/env node
// Fail if the app-verify helper checkout is still in the caller workspace.
// job-kit and other working_directory: "." callers would otherwise lint,
// format, and test that tree (including tests/fixtures/app-nest-fail-test).
import { existsSync } from "node:fs";
import { join } from "node:path";

const workspace = process.env.GITHUB_WORKSPACE;
if (!workspace) {
  console.error("GITHUB_WORKSPACE is unset");
  process.exit(1);
}

const helper = join(workspace, ".github-workflows-src");
if (existsSync(helper)) {
  console.error(`.github-workflows-src still present at ${helper}`);
  process.exit(1);
}

const poison = join(helper, "tests/fixtures/app-nest-fail-test/fail.spec.js");
if (existsSync(poison)) {
  console.error(`helper still contains fail.spec.js at ${poison}`);
  process.exit(1);
}

console.log("OK .github-workflows-src is gone");
