// docs/release.md's caller: a closed planning milestone gets a group of its
// own, so its no-op run can't replace a waiting push run (.github#303).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { evalGroup, foldedGroup } from "./concurrency-expr.mjs";
// release-version's own rules (no dependencies, unlike run.mjs).
import {
  isReleaseMilestone,
  milestoneQueueWarning,
} from "../release/semantic/milestone-title.mjs";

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

// Where the group and run.mjs disagree: startsWith ignores case (#328); the
// group keeps any title with a leading space in the queue, while run.mjs
// trims every kind of leading whitespace (#307). Accepted until the next
// major (option 1B); run.mjs warns on each (milestoneQueueWarning).
const ACCEPTED = "accepted until the next major (1B); run.mjs warns";
const KNOWN_GAPS = new Map([
  ["V1.2.0", `#328, ${ACCEPTED}`],
  ["V2 roadmap", `#328, ${ACCEPTED}`],
  ["\tv1.2.0", `#307, ${ACCEPTED}`],
  ["\u00a0v1.2.0", `#307, ${ACCEPTED}`],
  [" Visual polish", `#307, ${ACCEPTED}`],
  [" V1", `#307, ${ACCEPTED}`],
  ["\n v1", `#307, ${ACCEPTED}`],
  ["\ufeffv1", `#307, ${ACCEPTED}`],
]);

test("the callers' group agrees with run.mjs's release-title rule, except the tracked gaps", () => {
  const release = isReleaseMilestone;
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
    "  v1",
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
      // run.mjs's warning fires exactly where the documented group and its
      // rule disagree, so a change to either side fails here (.github#328).
      assert.equal(
        milestoneQueueWarning(title) !== "",
        queued !== want,
        `${doc} ${JSON.stringify(title)}: milestoneQueueWarning and the group disagree`,
      );
      if (KNOWN_GAPS.has(title)) {
        assert.notEqual(
          queued,
          want,
          `${doc} ${JSON.stringify(title)}: no longer a gap (${KNOWN_GAPS.get(title)}): drop it from KNOWN_GAPS`,
        );
      } else {
        assert.equal(queued, want, `${doc} ${JSON.stringify(title)}`);
      }
    }
  }
});
