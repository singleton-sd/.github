// docs/release.md's caller: a closed planning milestone gets a group of its
// own, so its no-op run can't replace a waiting push run (.github#303).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { evalGroup, foldedGroup } from "./concurrency-expr.mjs";

const read = (doc) =>
  readFileSync(new URL(`../docs/${doc}`, import.meta.url), "utf8");
const callerBlock = (doc) =>
  read(doc).split("### Caller")[1].split("```yaml\n")[1].split("```")[0];
// Job-level in release.md (a run the job's if: skips never holds the group).
const releaseExpr = () => foldedGroup(callerBlock("release.md"), 6);
const QUEUE = "release-version-refs/heads/main";

test("release.md caller: a planning milestone stays out of the release queue", () => {
  const block = callerBlock("release.md");
  assert.match(
    block,
    /^ {4}concurrency:\n {6}group: >-\n(?: {8}.*\n)+ {6}cancel-in-progress: false\n/m,
  );
  const group = (github) => evalGroup(releaseExpr(), github);
  const milestone = (title) =>
    group({
      event_name: "milestone",
      run_id: 42,
      ref: "refs/heads/main",
      event: { milestone: { title } },
    });
  for (const title of [
    "Visual polish",
    "Q1 planning",
    "next",
    "",
    "version 2",
    "vNext",
  ]) {
    assert.equal(milestone(title), "release-noop-42", JSON.stringify(title));
  }
  for (const title of ["v1.2.0", "v0.1.0", "v9", " v1.2.0"]) {
    assert.equal(milestone(title), QUEUE, JSON.stringify(title));
  }
  const main = { run_id: 42, ref: "refs/heads/main" };
  assert.equal(group({ event_name: "push", ...main }), QUEUE);
  assert.equal(group({ event_name: "workflow_dispatch", ...main }), QUEUE);
  assert.equal(
    group({ event_name: "push", run_id: 42, ref: "refs/heads/x" }),
    "release-version-refs/heads/x",
  );
});

// One group for every Release workflow in a repository (.github#302).
test("release.md and assets.md callers use the same group", () => {
  assert.equal(releaseExpr(), foldedGroup(callerBlock("assets.md"), 2));
});

// release-version's own rule, read from release/semantic/run.mjs (importing
// it would need semantic-release installed).
function isReleaseMilestone() {
  const src = readFileSync(
    new URL("../release/semantic/run.mjs", import.meta.url),
    "utf8",
  );
  const line =
    "export const isReleaseMilestone = (title) => /^v\\d/.test(String(title ?? '').trim());";
  assert.ok(
    src.includes(line),
    "run.mjs's isReleaseMilestone changed: update this test and the callers' group",
  );
  return (title) => /^v\d/.test(String(title ?? "").trim());
}

// Where the group and run.mjs disagree today, each tracked: startsWith
// ignores case (.github#328); the group keeps any title with a leading space
// in the queue, while run.mjs trims every kind of leading whitespace
// (.github#307).
const KNOWN_GAPS = new Map([
  ["V1.2.0", "#328"],
  ["V2 roadmap", "#328"],
  ["\tv1.2.0", "#307"],
  ["\u00a0v1.2.0", "#307"],
  [" Visual polish", "#307"],
]);

test("the callers' group agrees with run.mjs's release-title rule, except the tracked gaps", () => {
  const release = isReleaseMilestone();
  const titles = [
    "v1.2.0",
    "v0",
    "v",
    "vNext",
    "Visual polish",
    " v1.2.0",
    " Visual polish",
    "",
    "1.2.0",
    ...KNOWN_GAPS.keys(),
  ];
  for (const [doc, indent, queue] of [
    ["release.md", 6, "release-version-refs/heads/main"],
    ["assets.md", 2, "release-version-refs/heads/main"],
  ]) {
    const expr = foldedGroup(callerBlock(doc), indent);
    for (const title of titles) {
      const group = evalGroup(expr, {
        event_name: "milestone",
        run_id: 42,
        ref: "refs/heads/main",
        event: { milestone: { title } },
      });
      const queued = group === queue;
      const want = release(title);
      if (KNOWN_GAPS.has(title)) {
        assert.notEqual(
          queued,
          want,
          `${doc} ${JSON.stringify(title)}: ${KNOWN_GAPS.get(title)} is fixed? drop it from KNOWN_GAPS`,
        );
      } else {
        assert.equal(queued, want, `${doc} ${JSON.stringify(title)}`);
      }
    }
  }
});
