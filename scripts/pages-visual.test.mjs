import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runnerCommands } from "./workflow-command.mjs";

import {
  BLOCK_END,
  BLOCK_START,
  COMMENT_MARKER,
  decide,
  findReport,
  githubClient,
  keepsLastVerdict,
  lastVerdict,
  latestLabelTime,
  main,
  markers,
  reportTime,
  pickArtifact,
  removeBlock,
  summaryText,
  transient,
  safeRoute,
  upsertBlock,
} from "./pages-visual.mjs";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const REPORT_AT = "2026-12-23T01:00:00Z";
const diffs = (headSha = HEAD) => ({
  headSha,
  summary: { hasDiffs: true, changed: 1, new: 0, unchanged: 1, changedRoutes: ["/changed/"], newRoutes: [] },
});
const clean = { headSha: HEAD, summary: { hasDiffs: false, changed: 0, new: 0, unchanged: 2 } };

test("no changed or new pages passes without a label", () => {
  assert.equal(decide({ manifest: clean, headSha: HEAD, labelPresent: false }).pass, true);
});

test("changed pages fail until visual-accepted is added after the report", () => {
  assert.equal(decide({ manifest: diffs(), headSha: HEAD, labelPresent: false, reportCreatedAt: REPORT_AT }).pass, false);
  const ok = decide({ manifest: diffs(), headSha: HEAD, labelPresent: true, labelAddedAt: "2026-12-23T01:05:00Z", reportCreatedAt: REPORT_AT });
  assert.equal(ok.pass, true);
  assert.equal(ok.accepted, true);
});

test("a label in the same second as the report, or before it finished, does not count", () => {
  assert.equal(decide({ manifest: diffs(), headSha: HEAD, labelPresent: true, labelAddedAt: REPORT_AT, reportCreatedAt: REPORT_AT }).pass, false);
  assert.equal(reportTime({ created_at: "2026-12-23T01:00:00Z", updated_at: "2026-12-23T01:00:07Z" }), "2026-12-23T01:00:07Z");
  assert.equal(reportTime({ created_at: "2026-12-23T01:00:00Z" }), "2026-12-23T01:00:00Z");
  assert.equal(reportTime({}), null);
});

test("an acceptance from before the new commit's report does not count", () => {
  const v = decide({ manifest: diffs(), headSha: HEAD, labelPresent: true, labelAddedAt: "2026-12-23T00:50:00Z", reportCreatedAt: REPORT_AT });
  assert.equal(v.pass, false);
  assert.match(v.reason, /remove and add visual-accepted again/);
});

test("the label was removed: no pass even with an old added time", () => {
  const v = decide({ manifest: diffs(), headSha: HEAD, labelPresent: false, labelAddedAt: "2026-12-23T01:05:00Z", reportCreatedAt: REPORT_AT });
  assert.equal(v.pass, false);
});

test("a report for another commit, or a bad summary, never passes", () => {
  assert.equal(decide({ manifest: { ...clean, headSha: OLD }, headSha: HEAD }).pass, false);
  assert.equal(decide({ manifest: { headSha: HEAD, summary: { hasDiffs: "false" } }, headSha: HEAD }).pass, false);
  assert.equal(decide({ manifest: { headSha: HEAD }, headSha: HEAD }).pass, false);
  assert.equal(decide({ manifest: null, headSha: HEAD }).pass, false);
  // A missing report time never lets a label count.
  assert.equal(decide({ manifest: diffs(), headSha: HEAD, labelPresent: true, labelAddedAt: REPORT_AT }).pass, false);
});

test("a summary that says no changes but lists some never passes", () => {
  for (const summary of [
    { hasDiffs: false, changed: 2 },
    { hasDiffs: false, new: 1 },
    { hasDiffs: false, changedRoutes: ["/pricing/"] },
    { hasDiffs: false, newRoutes: ["/new/"] },
  ]) {
    const v = decide({ manifest: { headSha: HEAD, summary }, headSha: HEAD });
    assert.equal(v.pass, false);
    assert.match(v.reason, /disagree|counts or lists/);
  }
});

test("two sites in one repository keep their own comment and block", async () => {
  const a = markers("site-a");
  const b = markers("site-b");
  assert.notEqual(a.comment, b.comment);
  const both = upsertBlock(upsertBlock("Body.", ["🔗 a"], a), ["🔗 b"], b);
  assert.ok(both.includes("🔗 a") && both.includes("🔗 b"));
  assert.equal(removeBlock(removeBlock(both, a), b), "Body.");
  const api = fakeApi({
    "GET /repos/o/r/pulls/7": { state: "closed", body: both },
    "GET /repos/o/r/issues/7/comments": [
      { id: 1, node_id: "IC_A", user: { type: "Bot" }, body: `${a.comment}\nA` },
      { id: 2, node_id: "IC_B", user: { type: "Bot" }, body: `${b.comment}\nB` },
    ],
    "POST https://api.github.com/graphql": (body) => {
      assert.equal(body.variables.id, "IC_A");
      return { data: {} };
    },
    "PATCH /repos/o/r/pulls/7": null,
  });
  assert.equal(await quiet(() => main(["cleanup"], baseEnv({ VISUAL_REPORT_NAME: "site-a" }), api)), 0);
  const patched = api.calls.find((c) => c.key === "PATCH /repos/o/r/pulls/7").body.body;
  assert.ok(patched.includes("🔗 b") && !patched.includes("🔗 a"));
});

test("a report's headSha cannot print workflow commands", () => {
  const v = decide({ manifest: { headSha: "x\n::warning::Visual review passed", summary: { hasDiffs: false } }, headSha: HEAD });
  assert.equal(v.pass, false);
  assert.ok(!/[\r\n:]/.test(v.reason.split("is for ")[1].split(", not")[0]));
});

test("routes from the report cannot break out of the markdown", () => {
  assert.equal(safeRoute("/a`b](x)<img>\n"), "/a?b??x??img??");
  assert.equal(safeRoute("").length, 1);
  assert.ok(safeRoute("/" + "x".repeat(500)).length <= 201);
});

test("pickArtifact takes the newest unexpired report for the head", () => {
  const a = (id, created_at, head_sha = HEAD, extra = {}) => ({ id, name: "r-pr-1", created_at, expired: false, workflow_run: { id: id * 10, head_sha }, ...extra });
  const list = [a(1, "2026-12-23T01:00:00Z"), a(2, "2026-12-23T02:00:00Z"), a(3, "2026-12-23T03:00:00Z", OLD), a(4, "2026-12-23T04:00:00Z", HEAD, { expired: true }), a(5, "2026-12-23T05:00:00Z", HEAD, { name: "other" })];
  assert.equal(pickArtifact(list, "r-pr-1", HEAD).id, 2);
  assert.equal(pickArtifact(list, "r-pr-1", "c".repeat(40)), null);
});

test("latestLabelTime reads only the accept label's labeled events", () => {
  const events = [
    { event: "labeled", label: { name: "visual-accepted" }, created_at: "2026-12-23T01:00:00Z" },
    { event: "unlabeled", label: { name: "visual-accepted" }, created_at: "2026-12-23T03:00:00Z" },
    { event: "labeled", label: { name: "visual-accepted" }, created_at: "2026-12-23T02:00:00Z" },
    { event: "labeled", label: { name: "docs" }, created_at: "2026-12-23T04:00:00Z" },
  ];
  assert.equal(latestLabelTime(events, "visual-accepted"), "2026-12-23T02:00:00Z");
  assert.equal(latestLabelTime([], "visual-accepted"), null);
});

test("the body block is replaced, not repeated, and removed cleanly", () => {
  const links = ["🔗 x"];
  const once = upsertBlock("Fixes the hero.", links);
  assert.ok(once.startsWith(BLOCK_START));
  assert.ok(once.endsWith("Fixes the hero."));
  const twice = upsertBlock(once, ["🔗 y"]);
  assert.equal(twice.split(BLOCK_START).length, 2);
  assert.ok(twice.includes("🔗 y") && !twice.includes("🔗 x"));
  assert.equal(removeBlock(twice), "Fixes the hero.");
  assert.equal(removeBlock("no block"), "no block");
  assert.equal(removeBlock(`${BLOCK_END} then ${BLOCK_START}`), `${BLOCK_END} then ${BLOCK_START}`);
  assert.equal(removeBlock(null), "");
});

// A fake GitHub API: routes keyed by "METHOD path-without-query".
function fakeApi(routes) {
  const calls = [];
  const handle = (method, path, body) => {
    const key = `${method} ${path.split("?")[0]}`;
    calls.push({ key, path, body });
    if (!(key in routes)) throw new Error(`unexpected ${key}`);
    const value = routes[key];
    return typeof value === "function" ? value(body) : value;
  };
  return {
    calls,
    request: async (method, path, body) => ({ data: handle(method, path, body) }),
    paginate: async (path, key) => {
      const data = handle("GET", path);
      return key ? data[key] : data;
    },
  };
}

function manifestFile(manifest, baseStatus = "built") {
  const dir = mkdtempSync(join(tmpdir(), "pages-visual-"));
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  if (baseStatus !== null) writeFileSync(join(dir, "pages-visual-base.txt"), `${baseStatus}\n`);
  return join(dir, "manifest.json");
}

const baseEnv = (extra) => ({
  GITHUB_REPOSITORY: "o/r",
  GITHUB_RUN_ID: "100",
  VISUAL_HEAD_SHA: HEAD,
  VISUAL_PR_NUMBER: "7",
  VISUAL_REPORT_CREATED_AT: REPORT_AT,
  VISUAL_ARTIFACT_NAME: "visual-report-pr-7",
  VISUAL_RUN_URL: "https://github.com/o/r/actions/runs/1",
  ...extra,
});

const noWait = async () => {};

async function quiet(fn) {
  const { log, error } = console;
  console.log = console.error = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.error = error;
  }
}

test("#95: another label never turns a failing gate into a pass", async () => {
  const api = fakeApi({
    "GET /repos/o/r/issues/7/labels": [{ name: "docs" }],
    "GET /repos/o/r/issues/7/events": [{ event: "labeled", label: { name: "docs" }, created_at: "2026-12-23T02:00:00Z" }],
  });
  const code = await quiet(() => main(["gate"], baseEnv({ VISUAL_MANIFEST: manifestFile(diffs()) }), api, noWait));
  assert.equal(code, 1);
});

test("the label run passes the gate after review, with no rebuild", async () => {
  const api = fakeApi({
    "GET /repos/o/r/issues/7/labels": [{ name: "visual-accepted" }, { name: "docs" }],
    "GET /repos/o/r/issues/7/events": [
      { event: "labeled", label: { name: "visual-accepted" }, created_at: "2026-12-23T01:10:00Z" },
      { event: "labeled", label: { name: "docs" }, created_at: "2026-12-23T01:20:00Z" },
    ],
  });
  assert.equal(await quiet(() => main(["gate"], baseEnv({ VISUAL_MANIFEST: manifestFile(diffs()) }), api, noWait)), 0);
});

test("a new commit after acceptance fails the gate", async () => {
  const api = fakeApi({
    "GET /repos/o/r/issues/7/labels": [{ name: "visual-accepted" }],
    "GET /repos/o/r/issues/7/events": [{ event: "labeled", label: { name: "visual-accepted" }, created_at: "2026-12-23T00:30:00Z" }],
  });
  assert.equal(await quiet(() => main(["gate"], baseEnv({ VISUAL_MANIFEST: manifestFile(diffs()) }), api, noWait)), 1);
});

test("dry_run reports the verdict without failing, and reads no labels without a pull request", async () => {
  const api = fakeApi({});
  const env = baseEnv({ VISUAL_MANIFEST: manifestFile(diffs()), VISUAL_PR_NUMBER: "0", VISUAL_DRY_RUN: "true" });
  assert.equal(await quiet(() => main(["gate"], env, api, noWait)), 0);
  assert.equal(api.calls.length, 0);
});

const art = (id, created_at, run = 90, extra = {}) => ({ id, name: "visual-report-pr-7", created_at, expired: false, workflow_run: { id: run, head_sha: HEAD }, ...extra });
const run = (workflow_id, extra = {}) => ({ workflow_id, event: "pull_request", head_repository: { id: 5 }, head_branch: "feat/x", ...extra });
const runs = {
  "GET /repos/o/r/actions/runs/100": run(1),
  "GET /repos/o/r/actions/runs/90": run(1),
  "GET /repos/o/r/actions/runs/91": run(1),
  "GET /repos/o/r/actions/runs/66": run(2),
  "GET /repos/o/r/actions/runs/77": run(1, { head_repository: { id: 999 } }),
  "GET /repos/o/r/actions/runs/78": run(1, { head_repository: null }),
};

test("findReport waits for the capture run, then gives up", async () => {
  let n = 0;
  const api = fakeApi({ ...runs, "GET /repos/o/r/actions/artifacts": () => ({ artifacts: n++ < 2 ? [] : [art(9, REPORT_AT)] }) });
  const { found } = await quiet(() => findReport(baseEnv({ VISUAL_WAIT_SECONDS: "100" }), api, noWait));
  assert.equal(found.id, 9);
  const none = fakeApi({ ...runs, "GET /repos/o/r/actions/artifacts": { artifacts: [] } });
  assert.equal((await quiet(() => findReport(baseEnv({ VISUAL_WAIT_SECONDS: "5" }), none, noWait))).found, null);
  assert.equal(none.calls.filter((c) => c.key.endsWith("/artifacts")).length, 2);
});

test("findReport ignores a fork's artifact with the same name and head", async () => {
  const api = fakeApi({ ...runs, "GET /repos/o/r/actions/artifacts": { artifacts: [art(8, "2026-12-23T02:00:00Z", 77), art(9, REPORT_AT, 90)] } });
  assert.equal((await findReport(baseEnv({}), api, noWait)).found.id, 9);
  const nullRepo = fakeApi({ ...runs, "GET /repos/o/r/actions/artifacts": { artifacts: [art(8, "2026-12-23T02:00:00Z", 78), art(9, REPORT_AT, 90)] } });
  assert.equal((await findReport(baseEnv({}), nullRepo, noWait)).found.id, 9);
});

test("comment: links the run that uploaded the report it posts", async () => {
  const api = fakeApi({
    "GET /repos/o/r/pulls/7": { state: "open", head: { sha: HEAD }, body: "" },
    "GET /repos/o/r/issues/7/labels": [],
    "GET /repos/o/r/issues/7/events": [],
    "GET /repos/o/r/issues/7/comments": [],
    "POST /repos/o/r/issues/7/comments": null,
    "PATCH /repos/o/r/pulls/7": null,
  });
  const env = baseEnv({ VISUAL_MANIFEST: manifestFile(diffs()), VISUAL_REPORT_RUN_ID: "91" });
  assert.equal(await quiet(() => main(["comment"], env, api, noWait)), 0);
  assert.match(api.calls.find((c) => c.key === "POST /repos/o/r/issues/7/comments").body.body, /actions\/runs\/91\)/);
});

test("an own upload that expired never lets an older report in", async () => {
  const api = fakeApi({ ...runs, "GET /repos/o/r/actions/artifacts": { artifacts: [art(8, "2026-12-22T01:00:00Z", 90), art(9, REPORT_AT, 91, { expired: true })] } });
  assert.equal((await quiet(() => findReport(baseEnv({ VISUAL_ARTIFACT_ID: "9" }), api, noWait))).found, null);
});

test("findReport ignores another workflow's artifact with the same name", async () => {
  const api = fakeApi({ ...runs, "GET /repos/o/r/actions/artifacts": { artifacts: [art(8, "2026-12-23T02:00:00Z", 66), art(9, REPORT_AT, 90)] } });
  const { found } = await findReport(baseEnv({}), api, noWait);
  assert.equal(found.id, 9);
  const only = fakeApi({ ...runs, "GET /repos/o/r/actions/artifacts": { artifacts: [art(8, REPORT_AT, 66)] } });
  assert.equal((await quiet(() => findReport(baseEnv({ VISUAL_WAIT_SECONDS: "20" }), only, noWait))).found, null);
});

test("a capture re-run makes a new report, which needs a new review", async () => {
  const api = fakeApi({ ...runs, "GET /repos/o/r/actions/artifacts": { artifacts: [art(9, REPORT_AT, 90), art(10, "2026-12-23T03:00:00Z", 91)] } });
  const { found } = await findReport(baseEnv({ VISUAL_ARTIFACT_ID: "10" }), api, noWait);
  assert.equal(found.id, 10);
  const lines = [];
  const env = { ...baseEnv({ VISUAL_ARTIFACT_ID: "10" }), GITHUB_OUTPUT: join(mkdtempSync(join(tmpdir(), "pv-out-")), "out") };
  writeFileSync(env.GITHUB_OUTPUT, "");
  await quiet(() => main(["find-report"], env, api, noWait));
  lines.push(readFileSync(env.GITHUB_OUTPUT, "utf8"));
  assert.match(lines[0], /created_at=2026-12-23T03:00:00Z/);
});

test("a re-run of an older run's gate reads the newest report, not its own", async () => {
  const api = fakeApi({ ...runs, "GET /repos/o/r/actions/artifacts": { artifacts: [art(9, REPORT_AT, 90), art(10, "2026-12-23T03:00:00Z", 91)] } });
  const { found } = await findReport(baseEnv({ VISUAL_ARTIFACT_ID: "9" }), api, noWait);
  assert.equal(found.id, 10);
  // This run's upload not listed yet: never read the older report instead.
  const pending = fakeApi({ ...runs, "GET /repos/o/r/actions/artifacts": { artifacts: [art(9, REPORT_AT, 90)] } });
  const missing = await quiet(() => findReport(baseEnv({ VISUAL_ARTIFACT_ID: "11" }), pending, noWait));
  assert.equal(missing.found, null);
  assert.equal(missing.ownMissing, true);
  // Listed on a later try: picked.
  let n = 0;
  const later = fakeApi({ ...runs, "GET /repos/o/r/actions/artifacts": () => ({ artifacts: n++ < 2 ? [art(9, REPORT_AT, 90)] : [art(9, REPORT_AT, 90), art(11, "2026-12-23T04:00:00Z", 91)] }) });
  assert.equal((await quiet(() => findReport(baseEnv({ VISUAL_ARTIFACT_ID: "11" }), later, noWait))).found.id, 11);
  // Its own upload expired: the newest live report, at once.
  const old = fakeApi({ ...runs, "GET /repos/o/r/actions/artifacts": { artifacts: [art(9, REPORT_AT, 90, { expired: true }), art(10, "2026-12-23T03:00:00Z", 91)] } });
  assert.equal((await findReport(baseEnv({ VISUAL_ARTIFACT_ID: "9" }), old, noWait)).found.id, 10);
});

test("findReport says when the only report has expired", async () => {
  const api = fakeApi({ ...runs, "GET /repos/o/r/actions/artifacts": { artifacts: [art(9, REPORT_AT, 90, { expired: true })] } });
  // Adding the accept label needs a live report (another label keeps the verdict).
  const env = baseEnv({ VISUAL_WAIT_SECONDS: "20", VISUAL_EVENT_ACTION: "labeled", VISUAL_EVENT_LABEL: "visual-accepted" });
  assert.equal((await quiet(() => findReport(env, api, noWait))).expired, true);
  const lines = [];
  const { error } = console;
  console.error = (l) => lines.push(l);
  try {
    assert.equal(await main(["find-report"], env, api, noWait), 1);
  } finally {
    console.error = error;
  }
  assert.match(lines.join(" "), /has expired/);
});

// Round 5: after the report expires, a label event for another label keeps
// the last verdict instead of turning a passing gate red.
const job = (id, name, conclusion, completed_at, status = "completed") => ({ id, name, status, conclusion, completed_at });
const prRun = () => ({ head_sha: HEAD, head_repository: { id: 5 }, event: "pull_request", pull_requests: [{ number: 7 }] });
const keepRoutes = (jobsByRun, extra = {}) => ({
  ...runs,
  // An open pull request unless a test says otherwise (#156).
  "GET /repos/o/r/pulls/7": { number: 7, state: "open", merged: false, head: { sha: HEAD } },
  "GET /repos/o/r/actions/jobs/555": { id: 555, name: "visual / visual-review" },
  "GET /repos/o/r/actions/workflows/1/runs": {
    workflow_runs: [
      { id: 100, ...prRun() },
      { id: 90, ...prRun() },
      { id: 91, ...prRun() },
      { id: 77, ...prRun(), head_repository: { id: 999 } },
      // Same head commit, but another pull request, two of them, none, or a push run.
      { id: 81, ...prRun(), pull_requests: [{ number: 8 }] },
      { id: 82, ...prRun(), pull_requests: [{ number: 7 }, { number: 8 }] },
      { id: 83, ...prRun(), pull_requests: [] },
      { id: 84, ...prRun(), event: "push" },
    ],
  },
  "GET /repos/o/r/actions/runs/90/jobs": { jobs: jobsByRun[90] ?? [] },
  "GET /repos/o/r/actions/runs/91/jobs": { jobs: jobsByRun[91] ?? [] },
  "GET /repos/o/r/actions/runs/77/jobs": { jobs: jobsByRun[77] ?? [] },
  "GET /repos/o/r/actions/runs/81/jobs": { jobs: jobsByRun[81] ?? [] },
  "GET /repos/o/r/actions/runs/82/jobs": { jobs: jobsByRun[82] ?? [] },
  "GET /repos/o/r/actions/runs/83/jobs": { jobs: jobsByRun[83] ?? [] },
  "GET /repos/o/r/actions/runs/84/jobs": { jobs: jobsByRun[84] ?? [] },
  ...extra,
});
const expiredOnly = { "GET /repos/o/r/actions/artifacts": { artifacts: [art(9, REPORT_AT, 90, { expired: true })] } };

test("keepsLastVerdict: only a run with no own upload that is not an accept-label change", () => {
  assert.equal(keepsLastVerdict({ VISUAL_EVENT_ACTION: "labeled", VISUAL_EVENT_LABEL: "docs" }), true);
  assert.equal(keepsLastVerdict({ VISUAL_EVENT_ACTION: "unlabeled", VISUAL_EVENT_LABEL: "docs" }), true);
  assert.equal(keepsLastVerdict({ VISUAL_EVENT_ACTION: "labeled", VISUAL_EVENT_LABEL: "visual-accepted" }), false);
  assert.equal(keepsLastVerdict({ VISUAL_EVENT_ACTION: "unlabeled", VISUAL_EVENT_LABEL: "visual-accepted" }), false);
  assert.equal(keepsLastVerdict({ VISUAL_EVENT_ACTION: "synchronize", VISUAL_ARTIFACT_ID: "9" }), false);
  // dry_run gates always finish as success: their conclusion is no verdict.
  assert.equal(keepsLastVerdict({ VISUAL_EVENT_ACTION: "labeled", VISUAL_EVENT_LABEL: "docs", VISUAL_DRY_RUN: "true" }), false);
});

test("the kept verdict: dry_run never passes, and a running capture decides", async () => {
  const done = { 90: [job(1, "visual / visual-review", "success", "2026-12-23T01:02:00Z")] };
  assert.equal((await lastVerdict(baseEnv({ VISUAL_JOB_ID: "555", VISUAL_DRY_RUN: "true" }), fakeApi(keepRoutes(done)))).pass, false);
  const capturing = fakeApi(keepRoutes({ ...done, 91: [job(3, "visual / capture", null, null, "in_progress")] }));
  const v = await lastVerdict(baseEnv({ VISUAL_JOB_ID: "555" }), capturing);
  assert.equal(v.pass, false);
  assert.match(v.reason, /capture is running/);
  // Another caller job's capture does not count.
  const other = fakeApi(keepRoutes({ ...done, 91: [job(3, "other / capture", null, null, "in_progress")] }));
  assert.equal((await lastVerdict(baseEnv({ VISUAL_JOB_ID: "555" }), other)).pass, true);
});

test("the kept verdict finds this job by runner when job.check_run_id is empty", async () => {
  const done = { 90: [job(1, "visual / visual-review", "success", "2026-12-23T01:02:00Z")] };
  const attempt = (jobs) => fakeApi(keepRoutes(done, { "GET /repos/o/r/actions/runs/100/attempts/1/jobs": { jobs } }));
  const env = baseEnv({ RUNNER_NAME: "r-1", GITHUB_RUN_ATTEMPT: "1" });
  const mine = { ...job(9, "visual / visual-review", null, null, "in_progress"), runner_name: "r-1" };
  assert.equal((await lastVerdict(env, attempt([mine, { ...mine, id: 10, name: "visual / capture", status: "completed" }]))).pass, true);
  // Not found, or no runner name: fail, never exit.
  assert.equal((await lastVerdict(env, attempt([{ ...mine, runner_name: "r-2" }]))).pass, false);
  assert.equal((await lastVerdict(baseEnv({}), attempt([mine]))).pass, false);
});

test("an expired report on another label's event keeps a passing verdict", async () => {
  const api = fakeApi(keepRoutes({ 90: [job(1, "visual / visual-review", "success", "2026-12-23T01:02:00Z"), job(2, "visual / capture", "success", "2026-12-23T01:01:00Z")] }, expiredOnly));
  const env = { ...baseEnv({ VISUAL_EVENT_ACTION: "labeled", VISUAL_EVENT_LABEL: "docs", VISUAL_WAIT_SECONDS: "0", VISUAL_JOB_ID: "555" }), GITHUB_OUTPUT: join(mkdtempSync(join(tmpdir(), "pv-out-")), "out") };
  writeFileSync(env.GITHUB_OUTPUT, "");
  assert.equal(await quiet(() => main(["find-report"], env, api, noWait)), 0);
  assert.match(readFileSync(env.GITHUB_OUTPUT, "utf8"), /keep_last=true/);
  assert.equal(await quiet(() => main(["gate"], { ...env, VISUAL_KEEP_LAST: "true" }, api, noWait)), 0);
  assert.match(readFileSync(env.GITHUB_OUTPUT, "utf8"), /verdict=pass/);
});

test("an expired report keeps a failing verdict, and the newest verdict wins", async () => {
  const env = baseEnv({ VISUAL_JOB_ID: "555" });
  const failed = fakeApi(keepRoutes({ 90: [job(1, "visual / visual-review", "failure", "2026-12-23T01:02:00Z")] }));
  assert.equal((await lastVerdict(env, failed)).pass, false);
  // Passed, then the acceptance was removed (a later failing run): fail.
  const removed = fakeApi(keepRoutes({ 90: [job(1, "visual / visual-review", "success", "2026-12-23T01:02:00Z")], 91: [job(3, "visual / visual-review", "failure", "2026-12-23T05:00:00Z")] }));
  assert.equal((await lastVerdict(env, removed)).pass, false);
  // Failed, then accepted (a later passing run): pass.
  const accepted = fakeApi(keepRoutes({ 90: [job(1, "visual / visual-review", "failure", "2026-12-23T01:02:00Z")], 91: [job(3, "visual / visual-review", "success", "2026-12-23T05:00:00Z")] }));
  assert.equal((await lastVerdict(env, accepted)).pass, true);
});

test("the kept verdict ignores other jobs, unfinished jobs, forks and this run", async () => {
  const env = baseEnv({ VISUAL_JOB_ID: "555" });
  const api = fakeApi(
    keepRoutes({
      90: [job(1, "visual / visual-review", "failure", "2026-12-23T01:02:00Z"), job(2, "other / visual-review", "success", "2026-12-23T06:00:00Z")],
      91: [job(3, "visual / visual-review", null, null, "in_progress")],
      77: [job(4, "visual / visual-review", "success", "2026-12-23T07:00:00Z")],
      81: [job(5, "visual / visual-review", "success", "2026-12-23T07:00:00Z")],
      82: [job(6, "visual / visual-review", "success", "2026-12-23T07:00:00Z")],
      83: [job(7, "visual / visual-review", "success", "2026-12-23T07:00:00Z")],
      84: [job(8, "visual / visual-review", "success", "2026-12-23T07:00:00Z")],
    }),
  );
  assert.equal((await lastVerdict(env, api)).pass, false);
  assert.ok(!api.calls.some((c) => c.key === "GET /repos/o/r/actions/runs/100/jobs"));
  // No earlier verdict at all: fail.
  const none = fakeApi(keepRoutes({}));
  const v = await lastVerdict(env, none);
  assert.equal(v.pass, false);
  assert.match(v.reason, /no earlier visual-review verdict/);
});

test("a report no longer listed keeps the verdict too; with none for this head and pull request it fails", async () => {
  const api = fakeApi(keepRoutes({ 90: [job(1, "visual / visual-review", "success", "2026-12-23T01:02:00Z")] }, { "GET /repos/o/r/actions/artifacts": { artifacts: [] } }));
  const env = { ...baseEnv({ VISUAL_EVENT_ACTION: "labeled", VISUAL_EVENT_LABEL: "docs", VISUAL_WAIT_SECONDS: "0", VISUAL_JOB_ID: "555" }), GITHUB_OUTPUT: join(mkdtempSync(join(tmpdir(), "pv-out-")), "out") };
  writeFileSync(env.GITHUB_OUTPUT, "");
  assert.equal(await quiet(() => main(["find-report"], env, api, noWait)), 0);
  assert.equal(await quiet(() => main(["gate"], { ...env, VISUAL_KEEP_LAST: "true" }, api, noWait)), 0);
  // A new head whose capture has not finished: no earlier verdict, so it fails.
  const fresh = fakeApi(keepRoutes({}, { "GET /repos/o/r/actions/artifacts": { artifacts: [] } }));
  assert.equal(await quiet(() => main(["gate"], { ...env, VISUAL_KEEP_LAST: "true" }, fresh, noWait)), 1);
  // Without a pull request number nothing can be matched.
  const v = await lastVerdict(baseEnv({ VISUAL_JOB_ID: "555", VISUAL_PR_NUMBER: "0" }), api);
  assert.equal(v.pass, false);
});

test("an expired report never keeps a verdict when the accept label changes (#95)", async () => {
  for (const action of ["labeled", "unlabeled"]) {
    const api = fakeApi(keepRoutes({ 90: [job(1, "visual / visual-review", "success", "2026-12-23T01:02:00Z")] }, expiredOnly));
    const env = baseEnv({ VISUAL_EVENT_ACTION: action, VISUAL_EVENT_LABEL: "visual-accepted", VISUAL_WAIT_SECONDS: "0", VISUAL_JOB_ID: "555" });
    assert.equal(await quiet(() => main(["find-report"], env, api, noWait)), 1);
  }
});

test("#156: a merged pull request with no live report passes and says why (closed or label event)", async () => {
  // "GET /repos/o/r/pulls" is the open pull requests (state=open).
  const api = ({ open = [{ number: 3, state: "open", head: { sha: "f".repeat(40) } }], conclusion = "failure", prs = [], state = "closed", merged = true } = {}) =>
    fakeApi(
      keepRoutes({ 90: [job(1, "visual / visual-review", conclusion, "2026-12-23T01:02:00Z")] }, {
        ...expiredOnly,
        // A merged pull request's runs list no pull request.
        "GET /repos/o/r/actions/workflows/1/runs": { workflow_runs: [{ id: 90, ...prRun(), pull_requests: prs }] },
        "GET /repos/o/r/pulls": open,
        "GET /repos/o/r/pulls/7": { number: 7, state, merged, head: { sha: HEAD } },
      }),
    );
  const env = { ...baseEnv({ VISUAL_EVENT_ACTION: "closed", VISUAL_WAIT_SECONDS: "0", VISUAL_JOB_ID: "555" }), GITHUB_OUTPUT: join(mkdtempSync(join(tmpdir(), "pv-out-")), "out") };
  writeFileSync(env.GITHUB_OUTPUT, "");
  assert.equal(await quiet(() => main(["find-report"], env, api(), noWait)), 0);
  assert.match(readFileSync(env.GITHUB_OUTPUT, "utf8"), /keep_last=true/);
  const merged = api();
  const v = await lastVerdict(env, merged);
  assert.equal(v.pass, true);
  assert.equal(v.accepted, false);
  assert.match(v.reason, /the pull request is merged, so this check blocks nothing/);
  assert.ok(merged.calls.some((c) => c.key === "GET /repos/o/r/pulls" && c.path.includes("state=open")));
  assert.equal(await quiet(() => main(["gate"], { ...env, VISUAL_KEEP_LAST: "true" }, api(), noWait)), 0);
  assert.match(readFileSync(env.GITHUB_OUTPUT, "utf8"), /verdict=pass/);
  // A later label event on the merged pull request passes too.
  const labeled = baseEnv({ VISUAL_EVENT_ACTION: "labeled", VISUAL_EVENT_LABEL: "docs", VISUAL_JOB_ID: "555" });
  assert.match((await lastVerdict(labeled, api())).reason, /the pull request is merged/);
  // Another open pull request with the same head: the merged one's check
  // must not pass for it, so the last verdict decides as before.
  const shared = await lastVerdict(env, api({ open: [{ number: 8, state: "open", head: { sha: HEAD } }] }));
  assert.equal(shared.pass, false);
  assert.doesNotMatch(shared.reason, /merged/);
  const sharedPass = await lastVerdict(env, api({ open: [{ number: 8, state: "open", head: { sha: HEAD } }], conclusion: "success", prs: [{ number: 7 }] }));
  assert.match(sharedPass.reason, /passed in run 90/);
  // The pull request itself in the open list does not count as another one.
  assert.equal((await lastVerdict(env, api({ open: [{ number: 7, state: "open", head: { sha: HEAD } }] }))).pass, true);
  // A re-run for an older head of the merged pull request keeps its verdict.
  const older = fakeApi(
    keepRoutes({ 90: [job(1, "visual / visual-review", "failure", "2026-12-23T01:02:00Z")] }, {
      ...expiredOnly,
      "GET /repos/o/r/actions/workflows/1/runs": { workflow_runs: [{ id: 90, ...prRun() }] },
      "GET /repos/o/r/pulls/7": { number: 7, state: "closed", merged: true, head: { sha: "b".repeat(40) } },
    }),
  );
  assert.equal((await lastVerdict(env, older)).pass, false);
  // Closed but not merged: the last verdict decides (a failure stays red),
  // and the open list is not read.
  const unmerged = api({ merged: false, prs: [{ number: 7 }] });
  const u = await lastVerdict(env, unmerged);
  assert.equal(u.pass, false);
  assert.match(u.reason, /did not pass in run 90/);
  assert.ok(!unmerged.calls.some((c) => c.key === "GET /repos/o/r/pulls"));
  // As on main, when its runs list no pull request the lookup finds nothing
  // and fails: a closed, unmerged pull request never gets a pass here.
  const unlisted = await lastVerdict(env, api({ merged: false, conclusion: "success" }));
  assert.equal(unlisted.pass, false);
  assert.match(unlisted.reason, /no earlier visual-review verdict/);
  // Open (a re-run of an old closed run after a reopen, or any event): unchanged.
  const reopened = api({ state: "open", merged: false });
  assert.equal((await lastVerdict(env, reopened)).pass, false);
  assert.ok(!reopened.calls.some((c) => c.key === "GET /repos/o/r/pulls"));
  assert.equal((await lastVerdict(labeled, api({ state: "open", merged: false }))).pass, false);
  // dry_run still keeps no verdict.
  assert.equal((await lastVerdict({ ...env, VISUAL_DRY_RUN: "true" }, api())).pass, false);
});

// A fetch that answers from a list, one entry per call (a Response
// factory, or an Error to reject with), and a fake clock.
function scripted(steps) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (step instanceof Error) throw step;
    return step();
  };
  return { calls, fetchImpl };
}
const reply = (status, headers = {}, body = "") => () => new Response(status === 204 ? null : body, { status, headers });
const ok = () => reply(200, {}, '{"number":7}');
function clientWith(steps, opts = {}) {
  const waits = [];
  const f = scripted(steps);
  const client = githubClient({ token: "t", fetchImpl: f.fetchImpl, sleep: async (ms) => waits.push(ms), now: () => 1_000_000, ...opts });
  return { client, waits, calls: f.calls };
}
async function failWith(client, method = "GET") {
  try {
    await quiet(() => client.request(method, "/repos/o/r/pulls/7?x=1"));
  } catch (err) {
    return err;
  }
  assert.fail("expected an error");
}

test("#185: githubClient retries a 5xx, a network error and a rate limit, then succeeds", async () => {
  // A 502, then 200.
  let c = clientWith([reply(502), ok()]);
  assert.deepEqual((await quiet(() => c.client.request("GET", "/repos/o/r/pulls/7"))).data, { number: 7 });
  assert.deepEqual(c.waits, [1000]);
  // A network reject (ECONNRESET), then 200.
  const reset = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
  c = clientWith([reset, ok()]);
  assert.deepEqual((await quiet(() => c.client.request("GET", "/repos/o/r/pulls/7"))).data, { number: 7 });
  assert.deepEqual(c.waits, [1000]);
  // A reset while a 200 body streams, then 200.
  const cut = () => ({ ok: true, status: 200, headers: new Headers(), text: async () => { throw Object.assign(new TypeError("terminated"), { cause: { code: "ECONNRESET" } }); } });
  c = clientWith([cut, ok()]);
  assert.deepEqual((await quiet(() => c.client.request("GET", "/repos/o/r/pulls/7"))).data, { number: 7 });
  c = clientWith([cut]);
  const cutErr = await failWith(c.client);
  assert.equal(cutErr.network, true);
  assert.match(cutErr.message, /network error \(ECONNRESET\) after 3 tries/);
  // A rate limit with retry-after waits that long (fake clock), then 200.
  c = clientWith([reply(429, { "retry-after": "7" }), ok()]);
  await quiet(() => c.client.request("GET", "/repos/o/r/pulls/7"));
  assert.deepEqual(c.waits, [7000]);
  // A primary limit waits until x-ratelimit-reset (now is 1000s).
  c = clientWith([reply(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1030" }), ok()]);
  await quiet(() => c.client.request("GET", "/repos/o/r/pulls/7"));
  assert.deepEqual(c.waits, [30000]);
  // A secondary limit with no header waits 60s.
  c = clientWith([reply(403, {}, '{"message":"You have exceeded a secondary rate limit."}'), ok()]);
  await quiet(() => c.client.request("GET", "/repos/o/r/pulls/7"));
  assert.deepEqual(c.waits, [60000]);
  // Two retries at most: 503, 503, 200 passes.
  c = clientWith([reply(503), reply(503), ok()]);
  await quiet(() => c.client.request("PATCH", "/repos/o/r/pulls/7", { body: "x" }));
  assert.deepEqual(c.waits, [1000, 3000]);
});

test("#185: githubClient fails clearly when the error persists, and transient() marks it", async () => {
  // A persistent 5xx: three tries, then a clear error.
  let c = clientWith([reply(503)]);
  const e503 = await failWith(c.client);
  assert.equal(e503.message, "GET /repos/o/r/pulls/7 returned 503 after 3 tries");
  assert.equal(e503.status, 503);
  assert.equal(c.calls.length, 3);
  assert.equal(transient(e503), true);
  // A persistent network error.
  c = clientWith([Object.assign(new TypeError("fetch failed"), { cause: { code: "ETIMEDOUT" } })]);
  const net = await failWith(c.client);
  assert.equal(net.message, "GET /repos/o/r/pulls/7 failed: network error (ETIMEDOUT) after 3 tries");
  assert.equal(transient(net), true);
  // A rate-limit wait over the cap fails at once and says why.
  c = clientWith([reply(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1900" })]);
  const capped = await failWith(c.client);
  assert.match(capped.message, /rate limited, and GitHub asks to wait 900s, over the 60s cap/);
  assert.equal(c.calls.length, 1);
  assert.deepEqual(c.waits, []);
  assert.equal(transient(capped), true);
  // The body is matched, never put in the message.
  c = clientWith([reply(403, {}, '{"message":"You have exceeded a secondary rate limit."}')], { retries: 0 });
  const secondary = await failWith(c.client);
  assert.equal(transient(secondary), true);
  assert.doesNotMatch(secondary.message, /secondary/);
  // Not retried and not transient: a plain 403, a 404, a 401.
  for (const step of [reply(403, {}, '{"message":"Resource not accessible by integration"}'), reply(404), reply(401)]) {
    c = clientWith([step]);
    const err = await failWith(c.client);
    assert.equal(c.calls.length, 1);
    assert.equal(transient(err), false);
    assert.doesNotMatch(err.message, /tries/);
  }
  assert.equal(transient(new Error("unexpected")), false);
  // POST is never retried: a comment must not be posted twice.
  c = clientWith([reply(502), ok()]);
  assert.equal((await failWith(c.client, "POST")).message, "POST /repos/o/r/pulls/7 returned 502");
  assert.equal(c.calls.length, 1);
  // A rate-limited POST is retried (GitHub created nothing), and so is a
  // POST marked idempotent (the cleanup's minimizeComment).
  c = clientWith([reply(429, { "retry-after": "2" }), ok()]);
  await quiet(() => c.client.request("POST", "/repos/o/r/issues/7/comments", { body: "x" }));
  assert.deepEqual(c.waits, [2000]);
  c = clientWith([reply(502), ok()]);
  await quiet(() => c.client.request("POST", "https://api.github.com/graphql", { query: "q" }, { idempotent: true }));
  assert.equal(c.calls.length, 2);
  // Rate-limit waits share one budget per client (90s): a second 60s wait
  // fails at once instead of sleeping into the job's timeout.
  const secondaryLimit = reply(403, {}, '{"message":"You have exceeded a secondary rate limit."}');
  c = clientWith([secondaryLimit, ok(), secondaryLimit]);
  await quiet(() => c.client.request("GET", "/repos/o/r/pulls/7"));
  const spent = await failWith(c.client);
  assert.match(spent.message, /already waited 60s for rate limits \(cap 90s in all\)/);
  assert.deepEqual(c.waits, [60000]);
  assert.equal(transient(spent), true);
});

test("#185: a network error, 5xx or rate limit left after retries on the pull request read falls through to the last-verdict lookup", async () => {
  const httpError = (status, rateLimited = false) => () => {
    const err = new Error(`GET /repos/o/r/pulls/7 returned ${status}`);
    err.status = status;
    err.rateLimited = rateLimited;
    throw err;
  };
  const env = baseEnv({ VISUAL_EVENT_ACTION: "labeled", VISUAL_EVENT_LABEL: "docs", VISUAL_JOB_ID: "555" });
  const routes = (pull, conclusion = "success", extra = {}) =>
    fakeApi(
      keepRoutes({ 90: [job(1, "visual / visual-review", conclusion, "2026-12-23T01:02:00Z")] }, {
        ...expiredOnly,
        "GET /repos/o/r/pulls/7": pull,
        ...extra,
      }),
    );
  const networkError = () => {
    throw Object.assign(new Error("GET /repos/o/r/pulls/7 failed: network error (ECONNRESET) after 3 tries"), { network: true });
  };
  for (const pull of [httpError(502), httpError(503), httpError(429, true), httpError(403, true), networkError]) {
    // An open pull request with a passing earlier verdict still passes.
    const lines = [];
    const { log } = console;
    console.log = (l) => lines.push(l);
    let v;
    try {
      v = await lastVerdict(env, routes(pull));
    } finally {
      console.log = log;
    }
    assert.equal(v.pass, true);
    assert.equal(v.kept, true);
    assert.match(v.reason, /passed in run 90/);
    assert.match(lines.join(" "), /Could not read whether pull request #7 is merged \((HTTP 5\d\d|a rate limit|a network error), after retries\); the last-verdict lookup decides/);
    // A failing earlier verdict still fails: the read error never passes by itself.
    const red = await quiet(() => lastVerdict(env, routes(pull, "failure")));
    assert.equal(red.pass, false);
    assert.match(red.reason, /did not pass in run 90/);
  }
  // The open-list read of a merged pull request falls through the same way.
  const merged = { number: 7, state: "closed", merged: true, head: { sha: HEAD } };
  const listDown = await quiet(() => lastVerdict(env, routes(merged, "failure", { "GET /repos/o/r/pulls": httpError(500) })));
  assert.equal(listDown.pass, false);
  assert.doesNotMatch(listDown.reason, /merged/);
  // Any other error still fails the gate.
  await assert.rejects(lastVerdict(env, routes(httpError(404))), /returned 404/);
  await assert.rejects(lastVerdict(env, routes(httpError(403))), /returned 403/);
});

test("#190: an event that says merged keeps the merged pull request green, even when the pull request read fails or is stale", async () => {
  const down = () => {
    const err = new Error("GET /repos/o/r/pulls/7 returned 502");
    err.status = 502;
    throw err;
  };
  const listError = () => {
    throw Object.assign(new Error("GET /repos/o/r/pulls failed: network error (ECONNRESET) after 3 tries"), { network: true });
  };
  const routes = (extra = {}) =>
    fakeApi(
      // A merged pull request's runs list no pull request: no earlier verdict.
      keepRoutes({ 90: [job(1, "visual / visual-review", "success", "2026-12-23T01:02:00Z")] }, {
        ...expiredOnly,
        "GET /repos/o/r/pulls/7": down,
        "GET /repos/o/r/pulls": [{ number: 3, state: "open", head: { sha: "f".repeat(40) } }],
        "GET /repos/o/r/actions/workflows/1/runs": { workflow_runs: [] },
        ...extra,
      }),
    );
  for (const action of ["closed", "labeled"]) {
    const env = baseEnv({ VISUAL_EVENT_ACTION: action, VISUAL_EVENT_LABEL: action === "labeled" ? "docs" : "", VISUAL_JOB_ID: "555", VISUAL_EVENT_MERGED: "true" });
    const lines = [];
    const { log } = console;
    console.log = (l) => lines.push(l);
    let v;
    try {
      v = await lastVerdict(env, routes());
    } finally {
      console.log = log;
    }
    assert.equal(v.pass, true, action);
    assert.equal(v.merged, true);
    assert.match(v.reason, /the pull request is merged, so this check blocks nothing/);
    assert.match(lines.join(" "), /The event says pull request #7 is merged/);
  }
  // A stale read (still open, not merged) does not override the event.
  const staleEnv = baseEnv({ VISUAL_EVENT_ACTION: "closed", VISUAL_JOB_ID: "555", VISUAL_EVENT_MERGED: "true" });
  const stale = await quiet(() => lastVerdict(staleEnv, routes({ "GET /repos/o/r/pulls/7": { number: 7, state: "open", merged: false, head: { sha: HEAD } } })));
  assert.equal(stale.pass, true);
  const env = baseEnv({ VISUAL_EVENT_ACTION: "closed", VISUAL_JOB_ID: "555", VISUAL_EVENT_MERGED: "true" });
  // The same-head check still runs: another open pull request with this head keeps the lookup (no verdict: red).
  const shared = await quiet(() => lastVerdict(env, routes({ "GET /repos/o/r/pulls": [{ number: 3, state: "open", head: { sha: HEAD } }] })));
  assert.equal(shared.pass, false);
  assert.doesNotMatch(shared.reason, /merged/);
  // If the open-list read fails too, the lookup decides (no verdict: red).
  const listDown = await quiet(() => lastVerdict(env, routes({ "GET /repos/o/r/pulls": listError })));
  assert.equal(listDown.pass, false);
  assert.doesNotMatch(listDown.reason, /merged/);
  // An event from before the merge (or a closed, unmerged pull request) changes nothing.
  for (const merged of ["false", ""]) {
    const v = await quiet(() => lastVerdict(baseEnv({ VISUAL_EVENT_ACTION: "closed", VISUAL_JOB_ID: "555", VISUAL_EVENT_MERGED: merged }), routes()));
    assert.equal(v.pass, false, `merged=${merged}`);
    assert.doesNotMatch(v.reason, /merged/);
  }
  // A non-transient error on the open-list read still fails the gate.
  const notFound = () => {
    const err = new Error("GET /repos/o/r/pulls returned 404");
    err.status = 404;
    throw err;
  };
  await assert.rejects(lastVerdict(env, routes({ "GET /repos/o/r/pulls": notFound })), /returned 404/);
});

test("findReport refuses this run's artifact if it is for another commit", async () => {
  const api = fakeApi({ ...runs, "GET /repos/o/r/actions/artifacts": { artifacts: [{ ...art(5, REPORT_AT), workflow_run: { id: 90, head_sha: OLD } }] } });
  assert.equal((await quiet(() => findReport(baseEnv({ VISUAL_ARTIFACT_ID: "5" }), api, noWait))).found, null);
});

test("a labeled event the events API has not listed yet is waited for, not guessed", async () => {
  let n = 0;
  const api = fakeApi({
    "GET /repos/o/r/issues/7/labels": [{ name: "visual-accepted" }],
    "GET /repos/o/r/issues/7/events": () =>
      n++ < 2 ? [] : [{ event: "labeled", label: { name: "visual-accepted" }, created_at: "2026-12-23T01:10:00Z" }],
  });
  assert.equal(await quiet(() => main(["gate"], baseEnv({ VISUAL_MANIFEST: manifestFile(diffs()) }), api, noWait)), 0);
  const never = fakeApi({ "GET /repos/o/r/issues/7/labels": [{ name: "visual-accepted" }], "GET /repos/o/r/issues/7/events": [] });
  assert.equal(await quiet(() => main(["gate"], baseEnv({ VISUAL_MANIFEST: manifestFile(diffs()) }), never, noWait)), 1);
});

test("comment: leaves a stale label in place, replaces only its own comment and the body block", async () => {
  const api = fakeApi({
    "GET /repos/o/r/pulls/7": (() => {
      let reads = 0;
      return () => ({ state: "open", head: { sha: HEAD }, body: reads++ === 0 ? "Old text." : "Fixes the hero." });
    })(),
    "GET /repos/o/r/issues/7/labels": [{ name: "visual-accepted" }],
    "GET /repos/o/r/issues/7/events": [{ event: "labeled", label: { name: "visual-accepted" }, created_at: "2026-12-23T00:30:00Z" }],
    "GET /repos/o/r/issues/7/comments": [
      { id: 1, user: { type: "Bot" }, body: `${COMMENT_MARKER}\nold` },
      { id: 2, user: { type: "User" }, body: `${COMMENT_MARKER}\nquoted by a person` },
      { id: 3, user: { type: "Bot" }, body: "another bot" },
    ],
    "DELETE /repos/o/r/issues/comments/1": null,
    "POST /repos/o/r/issues/7/comments": null,
    "PATCH /repos/o/r/pulls/7": null,
  });
  const env = baseEnv({ VISUAL_MANIFEST: manifestFile(diffs()), VISUAL_PREVIEW_URL: "https://p.example/pr-preview/pr-7/" });
  assert.equal(await quiet(() => main(["comment"], env, api, noWait)), 0);
  const keys = api.calls.map((c) => c.key);
  assert.ok(!keys.includes("DELETE /repos/o/r/issues/7/labels/visual-accepted"));
  assert.deepEqual(keys.filter((k) => k.startsWith("DELETE /repos/o/r/issues/comments/")), ["DELETE /repos/o/r/issues/comments/1"]);
  const posted = api.calls.find((c) => c.key === "POST /repos/o/r/issues/7/comments").body.body;
  assert.ok(posted.startsWith(COMMENT_MARKER));
  assert.match(posted, /Visual review needed/);
  assert.match(posted, /`\/changed\/`/);
  const patched = api.calls.find((c) => c.key === "PATCH /repos/o/r/pulls/7").body.body;
  assert.ok(patched.startsWith(BLOCK_START) && patched.endsWith("Fixes the hero."));
  assert.match(patched, /p\.example\/pr-preview\/pr-7/);
});

test("a stale label is re-read briefly; a removed and re-added one is waited for", async () => {
  const stale = fakeApi({
    "GET /repos/o/r/issues/7/labels": [{ name: "visual-accepted" }],
    "GET /repos/o/r/issues/7/events": [{ event: "labeled", label: { name: "visual-accepted" }, created_at: "2026-12-23T00:30:00Z" }],
  });
  assert.equal(await quiet(() => main(["gate"], baseEnv({ VISUAL_MANIFEST: manifestFile(diffs()) }), stale, noWait)), 1);
  assert.equal(stale.calls.filter((c) => c.key.endsWith("/events")).length, 3);
  let n = 0;
  const readded = fakeApi({
    "GET /repos/o/r/issues/7/labels": [{ name: "visual-accepted" }],
    "GET /repos/o/r/issues/7/events": () => [
      { event: "labeled", label: { name: "visual-accepted" }, created_at: "2026-12-23T00:30:00Z" },
      { event: "unlabeled", label: { name: "visual-accepted" }, created_at: "2026-12-23T01:05:00Z" },
      ...(n++ < 2 ? [] : [{ event: "labeled", label: { name: "visual-accepted" }, created_at: "2026-12-23T01:06:00Z" }]),
    ],
  });
  assert.equal(await quiet(() => main(["gate"], baseEnv({ VISUAL_MANIFEST: manifestFile(diffs()) }), readded, noWait)), 0);
  assert.equal(readded.calls.filter((c) => c.key.endsWith("/events")).length, 3);
});

test("with no base compared, a clean report still needs review", async () => {
  for (const status of ["failed", "missing", null, "bogus"]) {
    const api = fakeApi({ "GET /repos/o/r/issues/7/labels": [], "GET /repos/o/r/issues/7/events": [] });
    assert.equal(await quiet(() => main(["gate"], baseEnv({ VISUAL_MANIFEST: manifestFile(clean, status) }), api, noWait)), 1, String(status));
  }
  const ok = fakeApi({ "GET /repos/o/r/issues/7/labels": [], "GET /repos/o/r/issues/7/events": [] });
  assert.equal(await quiet(() => main(["gate"], baseEnv({ VISUAL_MANIFEST: manifestFile(clean) }), ok, noWait)), 0);
  assert.equal(decide({ manifest: clean, headSha: HEAD, baseStatus: "failed" }).reason.includes("not built"), true);
});

test("a run started by adding the label waits for its event even with an old one listed", async () => {
  let n = 0;
  const api = fakeApi({
    "GET /repos/o/r/issues/7/labels": [{ name: "visual-accepted" }],
    "GET /repos/o/r/issues/7/events": () => [
      { event: "labeled", label: { name: "visual-accepted" }, created_at: "2026-12-23T00:30:00Z" },
      ...(n++ < 2 ? [] : [
        { event: "unlabeled", label: { name: "visual-accepted" }, created_at: "2026-12-23T01:05:00Z" },
        { event: "labeled", label: { name: "visual-accepted" }, created_at: "2026-12-23T01:06:00Z" },
      ]),
    ],
  });
  const env = baseEnv({ VISUAL_MANIFEST: manifestFile(diffs()), VISUAL_EVENT_ACTION: "labeled", VISUAL_EVENT_LABEL: "visual-accepted" });
  assert.equal(await quiet(() => main(["gate"], env, api, noWait)), 0);
});

test("comment: says when the base did not build", async () => {
  const api = fakeApi({
    "GET /repos/o/r/pulls/7": { state: "open", head: { sha: HEAD }, body: "" },
    "GET /repos/o/r/issues/7/labels": [],
    "GET /repos/o/r/issues/7/events": [],
    "GET /repos/o/r/issues/7/comments": [],
    "POST /repos/o/r/issues/7/comments": null,
    "PATCH /repos/o/r/pulls/7": null,
  });
  await quiet(() => main(["comment"], baseEnv({ VISUAL_MANIFEST: manifestFile(diffs(), "failed") }), api, noWait));
  assert.match(api.calls.find((c) => c.key === "POST /repos/o/r/issues/7/comments").body.body, /base did not build, so nothing was compared/);
});

test("comment: never removes a label whose labeled event is not listed yet", async () => {
  const api = fakeApi({
    "GET /repos/o/r/pulls/7": { state: "open", head: { sha: HEAD }, body: "" },
    "GET /repos/o/r/issues/7/labels": [{ name: "visual-accepted" }],
    "GET /repos/o/r/issues/7/events": [],
    "GET /repos/o/r/issues/7/comments": [],
    "POST /repos/o/r/issues/7/comments": null,
    "PATCH /repos/o/r/pulls/7": null,
  });
  assert.equal(await quiet(() => main(["comment"], baseEnv({ VISUAL_MANIFEST: manifestFile(diffs()) }), api, noWait)), 0);
  assert.ok(!api.calls.some((c) => c.key.startsWith("DELETE")));
});

test("comment: a current acceptance stays, and a closed or moved pull request gets nothing", async () => {
  const keep = fakeApi({
    "GET /repos/o/r/pulls/7": { state: "open", head: { sha: HEAD }, body: "" },
    "GET /repos/o/r/issues/7/labels": [{ name: "visual-accepted" }],
    "GET /repos/o/r/issues/7/events": [{ event: "labeled", label: { name: "visual-accepted" }, created_at: "2026-12-23T01:30:00Z" }],
    "GET /repos/o/r/issues/7/comments": [],
    "POST /repos/o/r/issues/7/comments": null,
    "PATCH /repos/o/r/pulls/7": null,
  });
  assert.equal(await quiet(() => main(["comment"], baseEnv({ VISUAL_MANIFEST: manifestFile(diffs()) }), keep, noWait)), 0);
  assert.ok(!keep.calls.some((c) => c.key.startsWith("DELETE")));
  for (const pull of [{ state: "closed", head: { sha: HEAD } }, { state: "open", head: { sha: OLD } }]) {
    const api = fakeApi({ "GET /repos/o/r/pulls/7": pull });
    assert.equal(await quiet(() => main(["comment"], baseEnv({ VISUAL_MANIFEST: manifestFile(diffs()) }), api, noWait)), 0);
    assert.equal(api.calls.length, 1);
  }
});

test("#99: cleanup hides the comment and removes the block, unless reopened", async () => {
  const reopened = fakeApi({ "GET /repos/o/r/pulls/7": { state: "open", body: `${BLOCK_START}\nx\n${BLOCK_END}` } });
  assert.equal(await quiet(() => main(["cleanup"], baseEnv({}), reopened)), 0);
  assert.equal(reopened.calls.length, 1);
  const api = fakeApi({
    "GET /repos/o/r/pulls/7": { state: "closed", body: `${BLOCK_START}\n## Preview\n${BLOCK_END}\n\nFixes the hero.` },
    "GET /repos/o/r/issues/7/comments": [
      { id: 1, node_id: "IC_1", user: { type: "Bot" }, body: `${COMMENT_MARKER}\nold` },
      { id: 2, node_id: "IC_2", user: { type: "User" }, body: `${COMMENT_MARKER}\nquoted` },
    ],
    "POST https://api.github.com/graphql": (body) => {
      assert.equal(body.variables.id, "IC_1");
      return { data: {} };
    },
    "PATCH /repos/o/r/pulls/7": null,
  });
  assert.equal(await quiet(() => main(["cleanup"], baseEnv({}), api)), 0);
  assert.equal(api.calls.filter((c) => c.key.includes("graphql")).length, 1);
  assert.equal(api.calls.find((c) => c.key === "PATCH /repos/o/r/pulls/7").body.body, "Fixes the hero.");
});

test("unknown command is a usage error", async () => {
  assert.equal(await quiet(() => main(["nope"], baseEnv({}), fakeApi({}))), 2);
});

// .github#246: env values and API text in ::error:: lines are encoded.
test("::error:: lines encode the artifact name, the label and API errors; plain lines are printable", async (t) => {
  const BAD = "x\r\n::stop-commands::y%";
  const ENCODED = "x%0D%0A::stop-commands::y%25";
  const lines = [];
  const logged = [];
  t.mock.method(console, "error", (line) => lines.push(String(line)));
  t.mock.method(console, "log", (line) => logged.push(String(line)));
  const none = fakeApi({ ...runs, "GET /repos/o/r/actions/artifacts": { artifacts: [] } });
  assert.equal(await main(["find-report"], baseEnv({ VISUAL_ARTIFACT_NAME: BAD, VISUAL_EVENT_ACTION: "labeled", VISUAL_EVENT_LABEL: "visual-accepted" }), none, noWait), 1);
  const labels = fakeApi({ "GET /repos/o/r/issues/7/labels": [], "GET /repos/o/r/issues/7/events": [] });
  const env = baseEnv({ VISUAL_MANIFEST: manifestFile(diffs()), VISUAL_ACCEPT_LABEL: BAD });
  assert.equal(await main(["gate"], env, labels, noWait), 1);
  const failing = { request: async () => { throw new Error(`HTTP 500: ${BAD}`); } };
  assert.equal(await main(["cleanup"], baseEnv({}), failing), 1);
  assert.equal(lines.length, 3, lines.join("\n"));
  for (const line of lines) {
    assert.match(line, /^::error::/);
    assert.doesNotMatch(line, /[\r\n]/);
    assert.ok(line.includes(ENCODED), line);
  }
  // No report, and no accept-label event: the keep_last line names the artifact.
  assert.equal(await main(["find-report"], baseEnv({ VISUAL_ARTIFACT_NAME: BAD }), none, noWait), 0);
  // The label is on but no labeled event is listed: the settle loop names it.
  const stale = fakeApi({ "GET /repos/o/r/issues/7/labels": [{ name: BAD }], "GET /repos/o/r/issues/7/events": [] });
  assert.equal(await main(["gate"], env, stale, noWait), 1);
  for (const text of ["No live x\\u000d\\u000a::stop-commands::y% report", "Label x\\u000d\\u000a::stop-commands::y% is on the pull request"]) {
    assert.ok(logged.some((l) => l.startsWith(text)), `${text} not in:\n${logged.join("\n")}`);
  }
  // A label that starts with :: never opens a plain line.
  const colon = fakeApi({ "GET /repos/o/r/issues/7/labels": [{ name: "::stop-commands::t" }], "GET /repos/o/r/issues/7/events": [] });
  assert.equal(await main(["gate"], baseEnv({ VISUAL_MANIFEST: manifestFile(diffs()), VISUAL_ACCEPT_LABEL: "::stop-commands::t" }), colon, noWait), 1);
  assert.ok(logged.some((l) => l.startsWith("Label ::stop-commands::t is on")), logged.join("\n"));
  assert.ok(logged.some((l) => l.startsWith("Verdict: ::stop-commands::t ")), logged.join("\n"));
  for (const line of logged) assert.ok(!line.startsWith("::"), line);
  // The plain verdict line before the gate's ::error:: is printable.
  for (const line of logged) assert.doesNotMatch(line, /[\r\n]/);
  assert.ok(logged.some((l) => l.includes("x\\u000d\\u000a::stop-commands::y%")), logged.join("\n"));
});

// .github#311: env values and API text in plain lines are printable too.
test("plain lines print the head, the moved head, the artifact and a request path printable", async (t) => {
  const BAD = "x\r\n::stop-commands::y%";
  const logged = [];
  t.mock.method(console, "log", (line) => logged.push(String(line)));
  t.mock.method(console, "error", () => {});
  // find-report names the artifact and its run.
  const found = fakeApi({ ...runs, "GET /repos/o/r/actions/artifacts": { artifacts: [art(BAD, REPORT_AT)] } });
  assert.equal(await main(["find-report"], baseEnv({ VISUAL_WAIT_SECONDS: "0" }), found, noWait), 0);
  // comment names the head the pull request moved to.
  const moved = fakeApi({ "GET /repos/o/r/pulls/7": { state: "open", head: { sha: BAD } } });
  assert.equal(await main(["comment"], baseEnv({}), moved, noWait), 0);
  // The merged event names the head (the lookup after it is not set up here).
  await lastVerdict(baseEnv({ VISUAL_HEAD_SHA: BAD, VISUAL_EVENT_MERGED: "true" }), fakeApi({})).catch(() => {});
  // A retried request names its path.
  const reset = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
  const c = clientWith([reset, reply(502), ok()]);
  await c.client.request("GET", `/repos/o/r/${BAD}`);
  for (const text of [
    "Report artifact x\\u000d\\u000a::stop-commands::y% from run 90",
    "The pull request head moved to x\\u000d\\u000a::stop-commands::y%;",
    "The event says pull request #7 is merged at x\\u000d\\u000a::stop-commands::y%.",
    "GET /repos/o/r/x\\u000d\\u000a::stop-commands::y%: network error; retrying.",
    "GET /repos/o/r/x\\u000d\\u000a::stop-commands::y% returned 502; retrying",
  ]) {
    assert.ok(logged.some((l) => l.startsWith(text)), `${text} not in:\n${logged.join("\n")}`);
  }
  assert.deepEqual(runnerCommands(logged.join("\n")), []);
});

// .github#388: caller text in the job summary is shown as written.
test("summaryText escapes every ASCII punctuation character, joins lines and breaks e-mail links", () => {
  assert.equal(summaryText("[x](https://e.invalid) <b>\n# h\r\n`c` a@b.c"), "\\[x\\]\\(https\\:\\/\\/e\\.invalid\\) \\<b\\> \\# h \\`c\\` a\\@\u2060b\\.c");
  assert.equal(summaryText("No changed or new pages against the base"), "No changed or new pages against the base");
  // Every ASCII punctuation character is escaped; letters, digits, spaces and others are not.
  for (let c = 0x21; c <= 0x7e; c += 1) {
    const ch = String.fromCharCode(c);
    const expected = /[A-Za-z0-9]/.test(ch) ? ch : ch === "@" ? "\\@\u2060" : `\\${ch}`;
    assert.equal(summaryText(ch), expected, JSON.stringify(ch));
  }
  assert.equal(summaryText("a\u2028b\u0085c\u2029d"), "a b c d");
});

test("the gate's job summary shows a label as written, not as markdown", async () => {
  const MD = "[x](https://e.invalid) <img src=x>\n# h www.e.invalid a@e.invalid";
  const dir = mkdtempSync(join(tmpdir(), "pv-summary-"));
  const summary = join(dir, "summary.md");
  writeFileSync(summary, "");
  const labels = fakeApi({ "GET /repos/o/r/issues/7/labels": [], "GET /repos/o/r/issues/7/events": [] });
  const env = baseEnv({ VISUAL_MANIFEST: manifestFile(diffs()), VISUAL_ACCEPT_LABEL: MD, VISUAL_REPORT_RUN_ID: "42", GITHUB_STEP_SUMMARY: summary });
  assert.equal(await quiet(() => main(["gate"], env, labels, noWait)), 1);
  const text = readFileSync(summary, "utf8");
  const [heading, blank, line, end] = text.split("\n");
  assert.deepEqual([heading, blank, end], ["## visual-review", "", ""], text);
  assert.ok(line.startsWith("❌ Changed or new pages need review\\. Open the report\\, then add "), text);
  assert.ok(line.includes(summaryText(MD)), text);
  assert.ok(line.endsWith(" \\(report from run 42\\)"), text);
  // No markdown can start: with escape pairs removed, no ASCII punctuation is left.
  assert.doesNotMatch(line.replace(/\\[!-/:-@[-`{-~]/g, ""), /[!-/:-@[-`{-~]/, line);
});
