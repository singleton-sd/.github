// .github#528: the image-test job skips a fork's pull request; self-test
// cannot start a fork PR of a caller, so the proof is the job's if:.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadYaml } from "./lint-contract.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflowPath = path.join(root, ".github/workflows/app-image-test.yml");
const selfTestPath = path.join(root, ".github/workflows/self-test.yml");
const appVerifyPath = path.join(root, ".github/workflows/app-verify.yml");
const FORK_IF =
  "${{ github.event.pull_request == null || github.event.pull_request.head.repo.full_name == github.repository }}";
const FORK_TOKEN =
  "${{ (github.event.pull_request == null || github.event.pull_request.head.repo.full_name == github.repository) && github.token || '' }}";
const RUNS_ON =
  "${{ fromJSON((inputs.docker_runs_on != '' && inputs.docker_runs_on || (format('{0}', github.event.repository.private) == 'true' && '[\"self-hosted\",\"linux\",\"arm64\",\"singleton-ci-docker\"]' || '[\"ubuntu-latest\"]'))) }}";

test("app-image-test.yml skips a fork's pull request before any step", () => {
  const raw = readFileSync(workflowPath, "utf8");
  const wf = loadYaml(raw);
  assert.deepEqual(wf.permissions, {});
  assert.deepEqual(wf.env, {
    NODE_DISABLE_COMPILE_CACHE: "1",
    DISABLE_V8_COMPILE_CACHE: "1",
  });
  assert.deepEqual(Object.keys(wf.jobs), ["image-test"]);
  const job = wf.jobs["image-test"];
  assert.equal(job.if, FORK_IF);
  assert.equal(job["timeout-minutes"], 30);
  assert.equal(job["runs-on"], RUNS_ON);
  assert.deepEqual(job.permissions, { contents: "read", packages: "read" });
  const checkouts = (job.steps ?? []).filter((s) =>
    String(s.uses ?? "").startsWith("actions/checkout@"),
  );
  assert.equal(checkouts.length, 2, "caller checkout and helper checkout");
  for (const step of checkouts) {
    assert.equal(step.with["persist-credentials"], false, step.name);
  }
  const run = (job.steps ?? []).find((s) => s.name === "Run image test");
  assert.equal(run.env.IMAGE_TEST_REQUIRED, "1");
  assert.equal(run.env.NODE_AUTH_TOKEN, FORK_TOKEN);
  assert.equal(run.env.WORKING_DIRECTORY, "${{ inputs.working_directory }}");
  assert.equal(run.env.SCRIPT, "${{ inputs.script }}");
  assert.match(run.run, /app-image-test-run\.sh/);
  assert.match(raw, /GITHUB_STEP_SUMMARY/);
  assert.match(raw, /workflow_ref/);
  assert.match(raw, /workflow_sha/);
  assert.equal(raw.includes("secrets: inherit"), false);
  assert.equal(raw.includes("${{ secrets."), false);
});

test("self-test cannot run the image test on a fork", () => {
  const raw = readFileSync(selfTestPath, "utf8");
  const wf = loadYaml(raw);
  const job = wf.jobs["app-image-test"];
  assert.ok(job, "self-test.yml must call app-image-test.yml");
  assert.equal(
    job.uses,
    "./.github/workflows/app-image-test.yml",
    "local ./ path only",
  );
  assert.equal(
    job.with.working_directory,
    "tests/fixtures/app-image-test",
  );
  // No job-level if: that would run the nested workflow on a fork; the
  // reusable job's if: skips, and self-test cannot open a fork PR.
  assert.equal(job.if, undefined);
  const verify = loadYaml(readFileSync(appVerifyPath, "utf8"));
  assert.equal(
    Object.hasOwn(verify.jobs, "image-test"),
    false,
    "must not be a job in app-verify.yml",
  );
});
