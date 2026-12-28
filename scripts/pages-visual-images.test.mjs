import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runnerCommands } from "./workflow-command.mjs";

import { imagesRef, main, marker, MAX_FILE_BYTES, readPng, selectPages, settings } from "./pages-visual-images.mjs";

const HEAD = "a".repeat(40);
const COMMIT = "c".repeat(40);
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
  Buffer.from("IHDR"),
  Buffer.alloc(17),
]);

const shot = (route, viewport, status, prFile = `pr/${viewport}.png`) => ({ route, viewport, status, prFile });
const page = (route, status) => [shot(route, "desktop", status), shot(route, "mobile", status)];

function report(routes, { headSha = HEAD } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "visual-images-"));
  mkdirSync(join(dir, "pr"));
  for (const name of ["desktop", "mobile"]) writeFileSync(join(dir, "pr", `${name}.png`), PNG);
  const hasDiffs = routes.some(({ status }) => status !== "unchanged");
  const manifest = { headSha, summary: { hasDiffs, changed: hasDiffs ? 1 : 0, new: 0, unchanged: 0 }, routes };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  return { dir, manifest };
}

/** The API calls this script makes, on a repository in memory. */
function fakeApi({ state = "open", head = HEAD, comments = [], refs = [] } = {}) {
  const calls = [];
  const known = new Set(refs);
  const fail = (status) => {
    throw Object.assign(new Error(`HTTP ${status}`), { status });
  };
  return {
    calls,
    known,
    comments,
    wrote: () => calls.filter(([method]) => method !== "GET"),
    async paginate() {
      return comments;
    },
    async request(method, path, body) {
      calls.push([method, path, body]);
      const at = path.replace("/repos/o/r", "");
      if (method === "GET") return { data: { state, head: { sha: head } } };
      if (at === "/git/blobs") return { data: { sha: "blob" } };
      if (at === "/git/trees") return { data: { sha: "tree" } };
      if (at === "/git/commits") return { data: { sha: COMMIT } };
      if (at === "/git/refs") known.add(body.ref);
      else if (at.startsWith("/git/refs/")) {
        const ref = at.replace("/git/", "");
        if (!known.has(ref)) fail(422);
        if (method === "DELETE") known.delete(ref);
      }
      return { data: {} };
    },
  };
}

const env = (dir, extra) => ({
  GITHUB_REPOSITORY: "o/r",
  GITHUB_RUN_ID: "7",
  VISUAL_REPORT_NAME: "visual-report",
  VISUAL_REPORT_DIR: dir,
  VISUAL_HEAD_SHA: HEAD,
  VISUAL_PR_NUMBER: "12",
  ...extra,
});
const bot = (body, id = 5) => ({ id, user: { type: "Bot" }, body });
const REF = "refs/visual/visual-report/pr-12";

test("a changed page is stored and shown for desktop and mobile", async () => {
  const { dir } = report([...page("/", "unchanged"), ...page("/pricing/", "changed")]);
  const api = fakeApi();
  const output = join(dir, "output");
  assert.equal(await main(["post"], env(dir, { GITHUB_OUTPUT: output }), api), 0);
  assert.equal(readFileSync(output, "utf8"), "images=2\n");
  assert.deepEqual([...api.known], [REF]);
  const tree = api.calls.find(([, path]) => path.endsWith("/git/trees"))[2].tree;
  assert.deepEqual(tree.map(({ path, mode }) => [path, mode]), [["1-desktop.png", "100644"], ["1-mobile.png", "100644"]]);
  const [method, path, { body }] = api.calls.at(-1);
  assert.deepEqual([method, path], ["POST", "/repos/o/r/issues/12/comments"]);
  for (const name of ["1-desktop", "1-mobile"]) {
    assert.ok(body.includes(`<img src="https://github.com/o/r/blob/${COMMIT}/${name}.png?raw=true"`));
  }
  assert.match(body, /<code>\/pricing\/<\/code>: changed/);
  assert.doesNotMatch(body, /<code>\/<\/code>/);
});

test("a new push updates the same comment and moves the ref", async () => {
  const { dir } = report(page("/", "changed"));
  const api = fakeApi({ comments: [bot("other", 4), bot(marker("visual-report"))], refs: [REF] });
  assert.equal(await main(["post"], env(dir), api), 0);
  assert.equal(api.calls.at(-1)[0], "PATCH");
  assert.equal(api.calls.at(-1)[1], "/repos/o/r/issues/comments/5");
  const move = api.calls.find(([method, path]) => method === "PATCH" && path.includes("/git/refs/"));
  assert.deepEqual(move[2], { sha: COMMIT, force: true });
});

test("a person's comment with the marker is never changed", async () => {
  const { dir } = report(page("/", "changed"));
  const api = fakeApi({ comments: [{ id: 5, user: { type: "User" }, body: marker("visual-report") }] });
  await main(["post"], env(dir), api);
  assert.equal(api.calls.at(-1)[0], "POST");
});

test("no changed page: the comment says so, and older images go", async () => {
  const { dir } = report(page("/", "unchanged"));
  const api = fakeApi({ comments: [bot(marker("visual-report"))], refs: [REF] });
  assert.equal(await main(["post"], env(dir), api), 0);
  assert.equal(api.known.size, 0);
  const comment = api.calls.find(([, path]) => path.includes("/issues/comments/"))[2].body;
  assert.match(comment, /No changed or new pages/);
  assert.doesNotMatch(comment, /<img/);
});

test("pages over the limit and removed pages are named", async () => {
  const { dir } = report([...page("/a/", "new"), ...page("/b/", "changed"), ...page("/gone/", "removed")]);
  const api = fakeApi();
  await main(["post"], env(dir, { VISUAL_MAX_PAGES: "1" }), api);
  const { body } = api.calls.at(-1)[2];
  assert.match(body, /<code>\/a\/<\/code>: new/);
  assert.match(body, /not shown here: `\/b\/`/);
  assert.match(body, /Removed: `\/gone\/`/);
});

test("only regular PNG files inside the report are read", () => {
  const { dir } = report([]);
  const outside = mkdtempSync(join(tmpdir(), "visual-outside-"));
  writeFileSync(join(outside, "x.png"), PNG);
  writeFileSync(join(dir, "page.png"), "<svg onload=alert(1)>");
  writeFileSync(join(dir, "big.png"), Buffer.concat([PNG, Buffer.alloc(MAX_FILE_BYTES)]));
  for (const [name, at] of [["wide", 16], ["high", 20]]) {
    const huge = Buffer.from(PNG);
    huge.writeUInt32BE(60_000, at);
    writeFileSync(join(dir, `${name}.png`), huge);
  }
  writeFileSync(join(dir, "short.png"), PNG.subarray(0, 18));
  symlinkSync(join(outside, "x.png"), join(dir, "link.png"));
  symlinkSync(outside, join(dir, "folder"));
  const reason = (file) => readPng(dir, file).reason;
  assert.equal(reason("pr/desktop.png"), null);
  assert.equal(reason("page.png"), "not a PNG");
  assert.equal(reason("big.png"), "too large");
  assert.equal(reason("wide.png"), "too many pixels");
  assert.equal(reason("high.png"), "too many pixels");
  assert.equal(reason("short.png"), "not a PNG");
  assert.equal(reason("link.png"), "not a regular file");
  assert.equal(reason("folder/x.png"), "outside the report");
  assert.equal(reason(`../${outside.split("/").at(-1)}/x.png`), "outside the report");
  assert.equal(reason("pr"), "not a regular file");
  assert.equal(reason("none.png"), "not readable");
  for (const file of [undefined, null, 1, "", "a\0.png"]) assert.equal(reason(file), "no file");
});

test("images over the total size are left out", () => {
  const { dir, manifest } = report([...page("/a/", "new"), ...page("/b/", "new")]);
  const { pages } = selectPages({ manifest, reportDir: dir, maxPages: 10, maxBytes: 3 * PNG.length });
  const shown = pages.flatMap(({ images }) => images.map(({ name, reason }) => name ?? reason));
  assert.deepEqual(shown, ["1-desktop.png", "1-mobile.png", "2-desktop.png", "the images are too large together"]);
});

test("pictures with too many pixels together are left out", () => {
  const { dir, manifest } = report([1, 2, 3].flatMap((n) => page(`/${n}/`, "new")));
  const big = Buffer.from(PNG);
  big.writeUInt32BE(4000, 16);
  big.writeUInt32BE(20_000, 20);
  for (const name of ["desktop", "mobile"]) writeFileSync(join(dir, "pr", `${name}.png`), big);
  const { pages } = selectPages({ manifest, reportDir: dir, maxPages: 10 });
  assert.equal(pages.flatMap(({ images }) => images.filter(({ name }) => name)).length, 5);
});

test("a change that has no column is named", async () => {
  const { dir } = report([...page("/", "unchanged"), shot("/", "mobile, menu open", "new"), shot("/", "<b>|x", "new")]);
  const api = fakeApi();
  await main(["post"], env(dir), api);
  assert.match(api.calls.at(-1)[2].body, /<code>\/<\/code>: changed/);
  assert.match(api.calls.at(-1)[2].body, /Also changed, only in the report: `mobile, menu open`, `\?b\?\?x`\n/);
});

test("the comment says when the base did not build", async () => {
  const { dir } = report(page("/", "new"));
  writeFileSync(join(dir, "pages-visual-base.txt"), "failed\n");
  const api = fakeApi();
  await main(["post"], env(dir), api);
  assert.match(api.calls.at(-1)[2].body, /The base did not build/);
});

test("a page address cannot add markdown or HTML", () => {
  const { dir, manifest } = report(page('/"><img src=x>`|\n# x', "changed"));
  const [{ route }] = selectPages({ manifest, reportDir: dir, maxPages: 10 }).pages;
  assert.doesNotMatch(route, /["<>`|\n]/);
});

test("a refused screenshot is not stored, and the comment says why", async () => {
  const { dir } = report([shot("/", "desktop", "changed"), shot("/", "mobile", "changed", "../x.png")]);
  const api = fakeApi();
  assert.equal(await main(["post"], env(dir), api), 0);
  assert.equal(api.calls.filter(([, path]) => path.endsWith("/git/blobs")).length, 1);
  assert.match(api.calls.at(-1)[2].body, /Not shown: not readable/);
});

test("nothing is written for a closed pull request, an older commit or a dry run", async () => {
  const { dir } = report(page("/", "changed"));
  const summary = join(dir, "summary.md");
  for (const [options, extra] of [
    [{ state: "closed" }, {}],
    [{ head: "b".repeat(40) }, {}],
    [{}, { VISUAL_DRY_RUN: "true", GITHUB_STEP_SUMMARY: summary, VISUAL_PR_NUMBER: "" }],
  ]) {
    const api = fakeApi(options);
    assert.equal(await main(["post"], env(dir, extra), api), 0);
    assert.deepEqual(api.wrote(), []);
  }
  assert.match(readFileSync(summary, "utf8"), /## Screenshots/);
});

test("a report for another commit or without routes fails", async () => {
  const other = report(page("/", "changed"), { headSha: "b".repeat(40) });
  assert.equal(await main(["post"], env(other.dir), fakeApi()), 1);
  const { dir, manifest } = report([]);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...manifest, routes: undefined }));
  assert.equal(await main(["post"], env(dir), fakeApi()), 1);
  // It says that pages changed, but lists none: never "no changed pages".
  const silent = report(page("/", "changed"));
  writeFileSync(join(silent.dir, "manifest.json"), JSON.stringify({ ...silent.manifest, routes: [] }));
  const api = fakeApi();
  assert.equal(await main(["post"], env(silent.dir), api), 1);
  assert.deepEqual(api.wrote(), []);
});

test("cleanup removes the images, unless the pull request was reopened", async () => {
  const comments = [bot(marker("visual-report"))];
  const closed = fakeApi({ state: "closed", comments, refs: [REF] });
  assert.equal(await main(["cleanup"], env("."), closed), 0);
  assert.equal(closed.known.size, 0);
  assert.doesNotMatch(closed.calls.find(([method]) => method === "PATCH")[2].body, /<img/);
  // Nothing was ever stored.
  assert.equal(await main(["cleanup"], env("."), fakeApi({ state: "closed" })), 0);
  const reopened = fakeApi({ comments, refs: [REF] });
  assert.equal(await main(["cleanup"], env("."), reopened), 0);
  assert.deepEqual(reopened.wrote(), []);
});

test("cleanup removes the images when the comment cannot be updated", async () => {
  const api = fakeApi({ state: "closed", comments: [bot(marker("visual-report"))], refs: [REF] });
  const { request } = api;
  api.request = async (method, ...rest) => {
    if (method === "PATCH") throw Object.assign(new Error("HTTP 404"), { status: 404 });
    return request(method, ...rest);
  };
  assert.equal(await main(["cleanup"], env("."), api), 1);
  assert.equal(api.known.size, 0);
});

test("a page that lost one screenshot is not removed", async () => {
  const { dir } = report([...page("/", "unchanged"), shot("/", "mobile, menu open", "removed", null)]);
  const api = fakeApi();
  await main(["post"], env(dir), api);
  const { body } = api.calls.at(-1)[2];
  assert.match(body, /<code>\/<\/code>: changed/);
  assert.doesNotMatch(body, /Removed:/);
});

test("a comment that would be too long names pages instead of showing them", async () => {
  const long = (index) => `/${index}/${"a".repeat(195)}`;
  const routes = Array.from({ length: 200 }, (_, index) => page(long(index), index < 100 ? "new" : "removed")).flat();
  const { dir } = report(routes);
  const api = fakeApi();
  const slug = `o/${"r".repeat(100)}`;
  const { request } = api;
  api.request = (method, path, ...rest) => request(method, path.replace(slug, "o/r"), ...rest);
  assert.equal(await main(["post"], env(dir, { VISUAL_MAX_PAGES: "30", GITHUB_REPOSITORY: slug }), api), 0);
  const { body } = api.calls.at(-1)[2];
  assert.ok(body.length <= 65_000, String(body.length));
  const shown = body.match(/<details/g).length;
  assert.ok(shown > 0 && shown < 30, String(shown));
  // Nothing is stored for a page that is only named.
  assert.equal(api.calls.filter(([, path]) => path.endsWith("/git/blobs")).length, shown * 2);
});

test("another API error fails", async () => {
  const api = fakeApi({ state: "closed", refs: [REF] });
  const { request } = api;
  api.request = async (method, ...rest) => {
    if (method === "DELETE") throw Object.assign(new Error("HTTP 403"), { status: 403 });
    return request(method, ...rest);
  };
  assert.equal(await main(["cleanup"], env("."), api), 1);
});

test("a refused ref update fails, and does not create the ref", async () => {
  const { dir } = report(page("/", "changed"));
  const api = fakeApi({ refs: [REF] });
  const { request } = api;
  api.request = async (method, ...rest) => {
    if (method === "PATCH") throw Object.assign(new Error("HTTP 403"), { status: 403 });
    return request(method, ...rest);
  };
  assert.equal(await main(["post"], env(dir), api), 1);
  assert.ok(!api.calls.some(([method, path]) => method === "POST" && path.endsWith("/git/refs")));
});

test("inputs that go into the ref are checked", async () => {
  assert.equal(imagesRef("a.b-1", 3), "visual/a.b-1/pr-3");
  for (const name of ["a/b", "-a", "a b", "a..b", "a.", "a.lock", "a".repeat(62)]) {
    assert.throws(() => settings(env(".", { VISUAL_REPORT_NAME: name })), /report_name/, name);
  }
  for (const pr of ["1.5", "x", "-1"]) assert.throws(() => settings(env(".", { VISUAL_PR_NUMBER: pr })));
  const { dir } = report(page("/", "changed"));
  for (const max of ["0", "31", "1.5", "x"]) assert.equal(await main(["post"], env(dir, { VISUAL_MAX_PAGES: max }), fakeApi()), 1);
  assert.equal(await main(["other"], env("."), fakeApi()), 2);
});

// .github#311: a thrown error is one encoded ::error:: line, never a raw report.
test("a thrown error prints one encoded ::error:: line", async (t) => {
  const BAD = "x\r\n::stop-commands::y%";
  const lines = [];
  t.mock.method(console, "error", (line) => lines.push(String(line)));
  t.mock.method(console, "log", (line) => lines.push(String(line)));
  for (const thrown of [new Error(`HTTP 500: ${BAD}`), `HTTP 500: ${BAD}`]) {
    lines.length = 0;
    const api = fakeApi({ state: "closed", refs: [REF] });
    const { request } = api;
    api.request = async (method, ...rest) => {
      if (method === "DELETE") throw thrown;
      return request(method, ...rest);
    };
    assert.equal(await main(["cleanup"], env("."), api), 1);
    assert.deepEqual(runnerCommands(lines.join("\n")), ["error"], lines.join("\n"));
    assert.ok(lines.includes("::error::pages-visual-images cleanup: HTTP 500: x%0D%0A::stop-commands::y%25"), lines.join("\n"));
  }
});
