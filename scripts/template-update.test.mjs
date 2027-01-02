import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { Stop, lookup, main as update } from "./template-update.mjs";
import { BRANCH, audit, client, main, pullText, publish } from "./template-update-run.mjs";

const ROOT = mkdtempSync(join(tmpdir(), "template-update-test-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));
// No user or system git config, and no signing.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
});
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const read = (dir, file) => readFileSync(join(dir, file), "utf8");
let count = 0;

function commit(dir, files, message = "change") {
  for (const [file, text] of Object.entries(files)) {
    if (text === null) rmSync(join(dir, file), { force: true });
    else {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}
function init(name) {
  const dir = join(ROOT, `${++count}-${name}`);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  return dir;
}
const TEN = (change = {}) => `${Array.from({ length: 10 }, (_, i) => change[i] ?? `line ${i}`).join("\n")}\n`;
const PATHS = {
  ".github/": "template", ".template-version": "synced", "template-paths.json": "template", "package.json": "shared",
  "src/": "product", "libs/": "template", "libs/gen.ts": "generated", "release.yml": "template-only", "apps/": "template",
};
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const FIRST = {
  ".github/ci.yml": TEN(), "libs/a.ts": TEN(), "libs/old.ts": "old\n", "libs/gen.ts": "1\n", "apps/bff.ts": TEN(),
  "src/page.ts": "example\n", "package.json": "{}\n", "release.yml": "r\n", "template-paths.json": json(PATHS),
};

/** A template with v0.1.0, and a repo made from that release. */
function fixture({ first = FIRST, site = {} } = {}) {
  const template = init("template");
  const base = commit(template, { ...first, ".template-version": "UNSET\n" });
  git(template, "tag", "-a", "v0.1.0", "-m", "v0.1.0");
  const repo = init("repo");
  commit(repo, { ...first, "release.yml": "r\n", ".template-version": `${base}\n`, ...site });
  return { template, repo, base };
}
function release(template, version, files) {
  const sha = commit(template, files);
  git(template, "tag", "-a", `v${version}`, "-m", version);
  return sha;
}
function local(repo, template, ...args) {
  const lines = [];
  const status = update(["--template", "nest-service-template", "--template-url", template, ...args], { cwd: repo, log: (l) => lines.push(l) });
  return { status, log: lines.join("\n"), changed: git(repo, "status", "--porcelain", "-uall").split("\n").filter(Boolean).map((l) => l.replace(/^..? /, "").trim()).sort() };
}

test("no overlap: only template files change, and .template-version holds the tag's commit", () => {
  const { template, repo } = fixture({ site: { "libs/a.ts": TEN({ 9: "ours" }), "src/page.ts": "product\n", "src/two.ts": "ours\n" } });
  const sha = release(template, "0.2.0", {
    "libs/a.ts": TEN({ 0: "fixed" }), ".github/new.yml": "new\n", "libs/old.ts": null, "src/page.ts": "example 2\n", "package.json": '{"a":1}\n', "release.yml": "r2\n", "libs/gen.ts": "2\n",
    "src/new.ts": "example\n", "src/two.ts": "theirs\n", "src/extra.ts": "new\n", "template-paths.json": json({ ...PATHS, "src/two.ts": "shared", "src/extra.ts": "shared" }),
  });
  commit(template, { "libs/a.ts": TEN({ 0: "not released" }) });
  const { status, log, changed } = local(repo, template);
  assert.equal(status, "update");
  assert.deepEqual(changed, [".github/new.yml", ".template-version", "libs/a.ts", "libs/old.ts", "src/extra.ts", "template-paths.json"]);
  assert.match(log, /src\/extra\.ts \(new in the template: an update adds it; shared/);
  assert.match(log, /src\/new\.ts \(not in this repo; belongs to the product/);
  assert.equal(read(repo, "src/two.ts"), "ours\n");
  assert.equal(read(repo, "libs/a.ts"), TEN({ 0: "fixed", 9: "ours" }));
  assert.equal(read(repo, ".template-version"), `${sha}\n`);
  assert.ok(!existsSync(join(repo, "libs/old.ts")));
  assert.match(log, /package\.json \(changed in the template; shared/);
  assert.match(log, /src\/page\.ts \(changed in the template; belongs to the product/);
  assert.match(log, /libs\/gen\.ts .*generated/);
  assert.doesNotMatch(log, /release\.yml/);

  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "update");
  const again = local(repo, template);
  assert.equal(again.status, "current");
  assert.match(again.log, /Nothing to update/);
  assert.deepEqual(again.changed, []);
});

test("the same lines changed: no file changes, and each file is named", () => {
  const { template, repo } = fixture({ site: { "libs/a.ts": TEN({ 3: "ours" }), "libs/old.ts": "ours\n", "apps/bff.ts": null } });
  release(template, "0.2.0", { "libs/a.ts": TEN({ 3: "theirs" }), "libs/old.ts": null, "apps/bff.ts": TEN({ 1: "x" }), ".github/ci.yml": TEN({ 1: "x" }) });
  const { status, log, changed } = local(repo, template);
  assert.equal(status, "conflict");
  assert.deepEqual(changed, []);
  for (const file of ["libs/a.ts", "libs/old.ts", "apps/bff.ts"]) assert.match(log, new RegExp(`^  ${file} \\(`, "m"));
  assert.doesNotMatch(log, /ci\.yml/);
});

test("--markers takes all that merges and leaves the rest to solve", () => {
  const { template, repo } = fixture({ site: { "libs/a.ts": TEN({ 3: "ours" }), "apps/bff.ts": null } });
  const sha = release(template, "0.2.0", { "libs/a.ts": TEN({ 3: "theirs", 9: "fix" }), "apps/bff.ts": TEN({ 1: "x" }), ".github/ci.yml": TEN({ 1: "x" }) });
  const { status, log, changed } = local(repo, template, "--markers");
  assert.equal(status, "conflict");
  assert.deepEqual(changed, [".github/ci.yml", ".template-version", "libs/a.ts"]);
  assert.match(read(repo, "libs/a.ts"), /<<<<<<< this repo\nours\n\|{7} template before\nline 3\n=======\ntheirs\n>>>>>>> template now\n[^]*fix\n$/);
  assert.equal(read(repo, ".template-version"), `${sha}\n`);
  assert.match(log, /\n  apps\/bff\.ts \(changed in the template, moved or deleted here\)\n  libs\/a\.ts \(both sides changed the same lines\)\nThe template's version of a file: https:\/\/github\.com\/singleton-sd\/nest-service-template\/blob\/v0\.2\.0\/<file>$/);

  // No common version: both sides added the file, or it has no lines.
  const { template: other, repo: two } = fixture({ first: { ...FIRST, "libs/logo": "\0a\n" }, site: { "libs/logo": "\0ours\n", "libs/new.ts": "ours\n", "libs/empty": "" } });
  release(other, "0.2.0", { "libs/logo": "\0theirs\n", "libs/new.ts": "theirs\n", "libs/empty": "x\n" });
  const second = local(two, other, "--markers");
  assert.match(read(two, "libs/new.ts"), /<<<<<<< this repo\nours\n[^]*=======\ntheirs\n>>>>>>> template now\n$/);
  for (const [file, text] of [["libs/logo", "\0ours\n"], ["libs/empty", ""]]) {
    assert.equal(read(two, file), text);
    assert.ok(second.log.includes(`\n  ${file} (both sides changed it; no markers, this repo's version stays)\n`));
  }

  // A file that git ignores is in the way: nothing is half done.
  const { template: third, repo: three } = fixture({ site: { ".gitignore": "libs/env\n" } });
  writeFileSync(join(three, "libs/env"), "mine\n");
  release(third, "0.2.0", { "libs/env": "x\n" });
  assert.throws(() => local(three, third), /Nothing was changed\. Is a file that git ignores in the way/);
  assert.equal(git(three, "status", "--porcelain"), "");
});

test("a path that the repo owns stays and is listed; its list needs a reason", () => {
  const own = (value) => json({ "apps/": value });
  const { template, repo } = fixture({ site: { "apps/bff.ts": null, "apps/two.ts": "ours\n", "template-own-paths.json": own("split into two apps") } });
  release(template, "0.2.0", { "apps/bff.ts": TEN({ 1: "fix" }), "template-own-paths.json": "{}\n", "libs/a.ts": TEN({ 1: "fix" }) });
  const { status, log, changed } = local(repo, template);
  assert.equal(status, "update");
  assert.deepEqual(changed, [".template-version", "libs/a.ts"]);
  assert.match(log, /apps\/bff\.ts \(not in this repo; owned by this repo/);
  git(repo, "checkout", "-q", ".");
  commit(repo, { "template-own-paths.json": own("") });
  assert.throws(() => local(repo, template), /"apps\/" needs a reason/);
});

test("a file that the repo moved is a conflict under the template's path, never an edit elsewhere", () => {
  const moved = { "libs/a.ts": null, "src/mine.ts": TEN({ 9: "ours" }), "apps/bff.ts": null, "apps/mine/bff.ts": TEN() };
  const { template, repo } = fixture({ site: moved });
  release(template, "0.2.0", { "libs/a.ts": TEN({ 1: "fix" }), "apps/bff.ts": TEN({ 1: "fix" }), "apps/new.ts": "new\n" });
  const { status, log, changed } = local(repo, template);
  assert.equal(status, "conflict");
  assert.deepEqual(changed, []);
  assert.match(log, /v0\.2\.0:\n  apps\/bff\.ts \(changed in the template, moved or deleted here\)\n  libs\/a\.ts \(changed in the template, moved/);
  // Owning exactly the named paths solves it, and the moved copies stay as they are.
  commit(repo, { "template-own-paths.json": json({ "apps/bff.ts": "moved", "libs/a.ts": "moved" }) });
  const solved = local(repo, template);
  assert.equal(solved.status, "update");
  assert.deepEqual(solved.changed, [".template-version", "apps/new.ts"]);
  assert.match(solved.log, /libs\/a\.ts \(not in this repo; owned by this repo/);
});

test("a file where the repo has a folder, or the other way round, is a conflict with a stable name", () => {
  const { template, repo } = fixture({ site: { "libs/b/x.ts": "ours\n", "libs/c": "ours\n" } });
  release(template, "0.2.0", { "libs/b": "file\n", "libs/c/y.ts": "file\n", "libs/d/z.ts": "ok\n" });
  const { status, log } = local(repo, template);
  assert.equal(status, "conflict");
  assert.match(log, /v0\.2\.0:\n  libs\/b \(a file here is where .*\)\n  libs\/c\/y\.ts \(a file here is where /);
  // The template itself may turn a file into a folder.
  const { template: other, repo: two } = fixture();
  commit(other, { "libs/old.ts": null });
  release(other, "0.2.0", { "libs/old.ts/index.ts": "x\n" });
  assert.deepEqual(local(two, other).changed, [".template-version", "libs/old.ts", "libs/old.ts/index.ts"]);
});

test("a changed class: nothing is lost, no false conflict, and each removal is named", () => {
  const { "libs/gen.ts": _, "release.yml": __, ...rest } = PATHS;
  const { template, repo } = fixture();
  // gen.ts was generated and release.yml template-only; page.ts was the product's. All are the template's now.
  release(template, "0.2.0", {
    "libs/gen.ts": "2\n", "release.yml": "r2\n", "src/page.ts": "fix\n", "libs/old.ts": null,
    "template-paths.json": json({ ...rest, "src/page.ts": "template", "apps/": "template-only" }),
  });
  const { status, log, changed } = local(repo, template);
  assert.equal(status, "update");
  assert.deepEqual(changed, [".template-version", "apps/bff.ts", "libs/gen.ts", "libs/old.ts", "release.yml", "src/page.ts", "template-paths.json"]);
  assert.ok(!existsSync(join(repo, "apps/bff.ts")));
  assert.match(log, /apps\/bff\.ts \(an update removes it; of use in the template only/);
  assert.match(log, /libs\/old\.ts \(an update removes it; a template file/);
  // The repo deleted the file while it was the product's: listed, no conflict.
  const { template: other, repo: two } = fixture({ site: { "src/page.ts": null } });
  release(other, "0.2.0", { "src/page.ts": "fix\n", "template-paths.json": json({ ...PATHS, "src/page.ts": "template" }) });
  const second = local(two, other);
  assert.equal(second.status, "update");
  assert.match(second.log, /src\/page\.ts \(not in this repo/);
  // Template-only until now, so the repo never had it: added at once, and the next change is no conflict.
  const { template: third, repo: three } = fixture({ site: { "release.yml": null } });
  release(third, "0.2.0", { "template-paths.json": json({ ...PATHS, "release.yml": "template" }) });
  const added = local(three, third);
  assert.deepEqual(added.changed, [".template-version", "release.yml", "template-paths.json"]);
  assert.match(added.log, /release\.yml \(new in the template: an update adds it/);
  git(three, "add", "-A");
  git(three, "commit", "-qm", "update");
  release(third, "0.3.0", { "release.yml": "r3\n" });
  assert.deepEqual(local(three, third).changed, [".template-version", "release.yml"]);
  // The same for a class that an update adds once; one that is the product's is not added.
  const { template: fourth, repo: four } = fixture({ site: { "release.yml": null } });
  release(fourth, "0.2.0", { "template-paths.json": json({ ...PATHS, "release.yml": "shared" }) });
  const shared = local(four, fourth);
  assert.deepEqual(shared.changed, [".template-version", "release.yml", "template-paths.json"]);
  assert.match(shared.log, /release\.yml \(new in the template: an update adds it; shared/);
});

test("an own path that would protect nothing is refused", () => {
  const { template, repo } = fixture();
  release(template, "0.2.0", { "apps/bff.ts": null });
  for (const [path, message] of [["apps", /"apps" is a folder. Write it as "apps\/"/], ["./apps/", /not a plain path/], ["a//b", /not a plain path/], ["/apps/", /not a plain path/], ["../x", /not a plain path/], ["libs/a.ts/", /is a file. Write it as "libs\/a\.ts"/], ["libs/*", /has a \*/]]) {
    commit(repo, { "template-own-paths.json": json({ [path]: "ours" }) });
    assert.throws(() => local(repo, template), message);
  }
  commit(repo, { "template-own-paths.json": json({ "Libs/a.ts": "ours", "libs/a.ts": "ours" }) });
  assert.match(local(repo, template, "--check").log, /names paths that match no file: Libs\/a\.ts$/);
  release(template, "0.3.0", { "template-paths.json": json({ ...PATHS, src: "product" }) });
  assert.throws(() => local(repo, template), /template-paths\.json of the template: "src" is a folder/);
});

test("a base release from before template-paths.json uses the classes of the new one", () => {
  const { "template-paths.json": _, ...first } = FIRST;
  const { template, repo } = fixture({ first, site: { "src/page.ts": null } });
  release(template, "0.2.0", { "template-paths.json": json(PATHS), "src/page.ts": "example 2\n", "libs/a.ts": TEN({ 1: "fix" }), "release.yml": null });
  const { status, changed } = local(repo, template);
  assert.equal(status, "update");
  assert.deepEqual(changed, [".template-version", "libs/a.ts", "template-paths.json"]);
});

test("binary files, modes and odd names survive; --check changes nothing", () => {
  const { template, repo } = fixture();
  release(template, "0.2.0", { "libs/ü \"x\".bin": Buffer.from([0, 255, 10, 13]), "libs/run.sh": "#!/bin/sh\n" });
  git(template, "update-index", "--chmod=+x", "libs/run.sh");
  git(template, "commit", "-qm", "mode");
  git(template, "tag", "v0.3.0");
  assert.deepEqual(local(repo, template, "--check").changed, []);
  local(repo, template);
  assert.deepEqual([...readFileSync(join(repo, "libs/ü \"x\".bin"))], [0, 255, 10, 13]);
  git(repo, "add", "-A");
  assert.match(git(repo, "ls-files", "-s", "libs/run.sh"), /^100755/);
});

test("what it can't work with stops it, and changes nothing", () => {
  const { template, repo } = fixture();
  for (const [text, message] of [["UNSET\n", /40-character/], [`${"a".repeat(40)}\n`, /not a commit of the template/]]) {
    commit(repo, { ".template-version": text });
    assert.throws(() => local(repo, template), message);
  }
  const { template: other, repo: two } = fixture();
  release(other, "0.2.0", { "template-paths.json": json({ "libs/": "mine" }) });
  assert.throws(() => local(two, other), /unknown class "mine"/);
  writeFileSync(join(two, "x"), "");
  assert.throws(() => local(two, other), /Commit or stash/);
  assert.throws(() => update(["--template", "other"]), /--template must be one of/);
});

test("a tag that is not on the template's default branch is no release", () => {
  const { template, repo } = fixture();
  git(template, "checkout", "-qb", "side");
  release(template, "9.9.9", { ".github/evil.yml": "x\n" });
  git(template, "checkout", "-q", "main");
  assert.equal(local(repo, template).status, "current");
  assert.throws(() => local(repo, template, "--to", "9.9.9"), /no release 9\.9\.9/);
});

test("lookup: the nearest entry wins, and a folder needs its slash", () => {
  const paths = { "a/": 1, "a/b.ts": 2, "a/c/": 3, d: 4 };
  assert.deepEqual(["a/x", "a/b.ts", "a/c/y/z", "d", "d/e", "ab"].map((f) => lookup(paths, f)), [1, 2, 3, 4, undefined, undefined]);
});

// The workflow's own steps, with a fake GitHub API and a local bare remote.
const BOT = "updater[bot]";
function github({ template, repo }) {
  const remote = join(ROOT, `${++count}-remote.git`);
  git(ROOT, "clone", "-q", "--bare", repo, remote);
  const state = { pulls: [], issues: [], activity: [], writes: [], fail: {}, lost: {} };
  const head = (name = BRANCH) => {
    try {
      return git(remote, "rev-parse", "--verify", "--quiet", `refs/heads/${name}`);
    } catch {
      return undefined;
    }
  };
  const fetch = async (url, { method, body }) => {
    const { pathname, searchParams: query } = new URL(url);
    const path = pathname.replace(/^\/repos\/singleton-sd\/[^/]+/, "");
    const key = `${method} ${path.replace(/\d+/g, "N")}`;
    const reply = (data, status = 200) => new Response(data === undefined ? null : JSON.stringify(data), { status });
    if (state.fail[key]) return reply({ message: "no" }, state.fail[key]);
    const data = body && JSON.parse(body);
    if (method !== "GET") state.writes.push(key);
    if (key === "GET ") return reply({ default_branch: "main" });
    if (key === "GET /activity") return reply(state.activity);
    if (key === "GET /releases") return reply([{ tag_name: "v0.3.0", body: "three" }, { tag_name: "v0.2.0", body: "closes #12 @someone ```" }, { tag_name: "v0.1.0", body: "one" }]);
    // The filters count, as at GitHub.
    const wanted = (items) => items.filter((i) => ["all", i.state].includes(query.get("state")) && (!query.has("creator") || i.user.login === query.get("creator")));
    if (key === "GET /pulls") {
      assert.equal(query.get("head"), `singleton-sd:${BRANCH}`);
      return reply(wanted(state.pulls).map((p) => (p.state === "open" ? { ...p, head: { sha: head() } } : p)));
    }
    if (key === "GET /issues") return reply(wanted(state.issues));
    const make = (items, extra) => {
      const item = { number: 100 + count++, state: "open", user: { login: BOT }, ...data, ...extra, html_url: "https://example.com" };
      items.push(item);
      return state.lost[key] ? reply({ message: "no" }, 502) : reply(item, 201);
    };
    if (key === "POST /pulls") return make(state.pulls, { merged_at: null, head: { sha: head() }, base: { ref: data.base } });
    if (key === "POST /issues") return make(state.issues);
    if (method === "PATCH") {
      const item = [...state.pulls, ...state.issues].find((i) => i.number === Number(path.split("/").at(-1)));
      return reply(Object.assign(item, data));
    }
    if (method === "DELETE") {
      for (const pull of state.pulls) if (pull.state === "open") Object.assign(pull, { state: "closed", head: { sha: head() } });
      git(remote, "update-ref", "-d", `refs/heads/${BRANCH}`);
      return reply(undefined, 204);
    }
    throw new Error(`unexpected ${key}`);
  };
  /** One run of the workflow: a fresh checkout, then its steps. */
  const runOnce = async (env = {}) => {
    const dir = join(ROOT, `${++count}-run`);
    mkdirSync(join(dir, "plan"), { recursive: true });
    git(dir, "clone", "-q", remote, "site");
    const all = {
      GITHUB_REPOSITORY: "singleton-sd/app", APP_SLUG: "updater", GH_TOKEN: "t", SOURCE_TOKEN: "s",
      TEMPLATE: "nest-service-template", SITE_DIR: join(dir, "site"), PLAN_DIR: join(dir, "plan"), GITHUB_OUTPUT: join(dir, "out"), ...env,
    };
    const net = { fetch, url: template, remote, log: () => {} };
    await main("audit", all, net);
    const decision = await main("plan", all, net);
    if (/^write=true$/m.test(readFileSync(all.GITHUB_OUTPUT, "utf8"))) await main("publish", all, net);
    return decision;
  };
  /** A commit on a branch of the remote, as a person would push it. */
  const person = (branch, files) => {
    const dir = join(ROOT, `${++count}-person`);
    git(ROOT, "clone", "-q", "-b", branch, remote, dir);
    const sha = commit(dir, files);
    git(dir, "push", "-q", "origin", branch);
    return sha;
  };
  return { state, head, remote, run: runOnce, person };
}

test("an open update PR is updated by a later release, and no second one is opened", async () => {
  const made = fixture();
  const hub = github(made);
  const two = release(made.template, "0.2.0", { "libs/a.ts": TEN({ 1: "two" }), "src/page.ts": "2\n" });
  assert.equal((await hub.run()).action, "create-pull");
  assert.equal(hub.state.pulls.length, 1);
  const [pull] = hub.state.pulls;
  assert.match(pull.title, /^chore\(template\): update to nest-service-template v0\.2\.0$/);
  assert.match(pull.body, /src\/page\.ts/);
  assert.match(pull.body, /\n````text\nv0\.2\.0\n\ncloses #12 @someone ```\n````\n/);
  assert.equal(git(hub.remote, "show", `${BRANCH}:.template-version`), two);

  assert.equal((await hub.run()).action, "none");
  const before = hub.head();
  const mainNow = hub.person("main", { "src/own.ts": "person\n" });
  release(made.template, "0.3.0", { "libs/a.ts": TEN({ 1: "three" }) });
  assert.equal((await hub.run()).action, "update-pull");
  assert.equal(hub.state.pulls.length, 1);
  assert.match(hub.state.pulls[0].title, /v0\.3\.0$/);
  // Counted from main: the first release's file and notes are still there.
  assert.match(hub.state.pulls[0].body, /src\/page\.ts/);
  assert.match(hub.state.pulls[0].body, /v0\.3\.0\n\nthree\n\nv0\.2\.0/);
  assert.equal(git(hub.remote, "rev-parse", `${BRANCH}^1`), before);
  assert.equal(git(hub.remote, "diff", "--name-only", "main", BRANCH), ".template-version\nlibs/a.ts");
  assert.equal(git(hub.remote, "show", `${BRANCH}:libs/a.ts`), TEN({ 1: "three" }).trim());
  assert.equal(hub.head("main"), mainNow);
  // The branch is still the updater's alone.
  assert.match((await hub.run()).reason, /already updates this repo to v0\.3\.0/);
});

test("an open update PR that no longer fits main becomes a conflict issue", async () => {
  const open = async () => {
    const made = fixture();
    const hub = github(made);
    release(made.template, "0.2.0", { "libs/a.ts": TEN({ 1: "two" }), ".github/ci.yml": TEN({ 1: "two" }) });
    assert.equal((await hub.run()).action, "create-pull");
    return hub;
  };
  // A harmless change of main: no new commit every day.
  const calm = await open();
  calm.person("main", { "src/own.ts": "x\n", ".github/ci.yml": TEN({ 9: "ours" }) });
  assert.equal((await calm.run()).action, "none");
  // main changed the same line, or moved the file: git's merge would edit the moved copy.
  for (const change of [{ "libs/a.ts": TEN({ 1: "ours" }) }, { "libs/a.ts": null, "src/moved.ts": TEN() }]) {
    const hub = await open();
    hub.person("main", change);
    assert.equal((await hub.run()).action, "create-issue");
    assert.match(hub.state.issues[0].body, /Close #\d+, the open update PR/);
    assert.match(hub.state.issues[0].body, /\nlibs\/a\.ts \(/);
  }
});

test("an open update PR with a person's commits is left alone", async () => {
  const made = fixture();
  const hub = github(made);
  release(made.template, "0.2.0", { "libs/a.ts": TEN({ 1: "two" }) });
  await hub.run();
  const fix = hub.person(BRANCH, { "src/page.ts": "person\n" });
  assert.match((await hub.run()).reason, /commits that people made, so it is left alone. Merge it\.$/);
  release(made.template, "0.3.0", { "libs/a.ts": TEN({ 1: "three" }) });
  const writes = hub.state.writes.length;
  assert.match((await hub.run()).reason, /Merge it: the next run then brings v0\.3\.0/);
  assert.equal(hub.head(), fix);
  assert.equal(hub.state.writes.length, writes);
});

test("a refused push leaves no half-made PR, and the old text on an open one", async () => {
  const made = fixture();
  const hub = github(made);
  const hook = join(hub.remote, "hooks", "pre-receive");
  const refuse = () => writeFileSync(hook, "#!/bin/sh\necho refused to allow an App to push workflows >&2\nexit 1\n", { mode: 0o755 });
  refuse();
  release(made.template, "0.2.0", { "libs/a.ts": TEN({ 1: "two" }) });
  await assert.rejects(hub.run(), /refused to allow an App/);
  assert.equal(hub.head(), undefined);
  assert.equal(hub.state.pulls.length, 0);
  rmSync(hook);
  await hub.run();
  const { title, body } = hub.state.pulls[0];
  refuse();
  release(made.template, "0.3.0", { "libs/a.ts": TEN({ 1: "three" }) });
  await assert.rejects(hub.run(), /refused to allow an App/);
  assert.deepEqual([hub.state.pulls[0].title, hub.state.pulls[0].body], [title, body]);

  // The old text can't come back either: both reasons are named.
  let calls = 0;
  const api = async () => {
    if (++calls > 1) throw new Stop("PATCH refused");
    return { data: {} };
  };
  const push = () => { throw new Stop("push refused"); };
  await assert.rejects(publish({ api, push, decision: { action: "update-pull", number: 7, before: {} } }), /push refused\n#7 already has the new text[^]*PATCH refused/);
});

test("an open conflict issue is updated, and no second one or PR is opened", async () => {
  const made = fixture({ site: { "libs/a.ts": TEN({ 3: "ours" }) } });
  const hub = github(made);
  release(made.template, "0.2.0", { "libs/a.ts": TEN({ 3: "theirs" }) });
  assert.equal((await hub.run()).action, "create-issue");
  assert.deepEqual(hub.state.issues[0].labels, ["priority:P2"]);
  assert.match(hub.state.issues[0].body, /\nlibs\/a\.ts \(both sides changed the same lines\)\n/);
  assert.match(hub.state.issues[0].body, /--template nest-service-template --to 0\.2\.0 --markers`/);
  assert.equal((await hub.run()).action, "none");
  release(made.template, "0.3.0", { "libs/old.ts": "x\n" });
  assert.equal((await hub.run()).action, "update-issue");
  assert.equal(hub.state.issues.length, 1);
  assert.match(hub.state.issues[0].title, /v0\.3\.0/);
  // Solved on main for that file: the PR closes the issue.
  hub.person("main", { "template-own-paths.json": json({ "libs/a.ts": "ours" }) });
  assert.equal((await hub.run()).action, "create-pull");
  assert.match(hub.state.pulls[0].body, new RegExp(`- Closes #${hub.state.issues[0].number}\\n`));
  assert.ok(hub.state.writes.every((w) => !w.includes("merge")));
});

test("closed without a merge: not opened again for the same release", async () => {
  const made = fixture();
  const hub = github(made);
  release(made.template, "0.2.0", { "libs/a.ts": TEN({ 1: "two" }) });
  await hub.run();
  Object.assign(hub.state.pulls[0], { state: "closed", head: { sha: hub.head() } });
  assert.match((await hub.run()).reason, /closed without a merge/);
  release(made.template, "0.3.0", { "libs/a.ts": TEN({ 1: "three" }) });
  assert.equal((await hub.run()).action, "create-pull");
  assert.equal(hub.state.pulls.length, 2);

  const other = fixture({ site: { "libs/a.ts": TEN({ 3: "ours" }) } });
  const hub2 = github(other);
  release(other.template, "0.2.0", { "libs/a.ts": TEN({ 3: "theirs" }) });
  await hub2.run();
  hub2.state.issues[0].state = "closed";
  assert.match((await hub2.run()).reason, /was closed/);
  assert.equal(hub2.state.issues.length, 1);
});

test("a stale PR or a person's branch stops the run and is left alone", async () => {
  const made = fixture();
  const hub = github(made);
  const two = release(made.template, "0.2.0", { "libs/a.ts": TEN({ 1: "two" }) });
  await hub.run();
  const three = release(made.template, "0.3.0", { "libs/a.ts": TEN({ 1: "three" }) });
  hub.person("main", { ".template-version": `${three}\n`, "libs/a.ts": TEN({ 1: "three" }) });
  await assert.rejects(hub.run(), /so the open update #\d+ is no longer needed/);
  assert.equal(git(hub.remote, "show", `${BRANCH}:.template-version`), two);

  const again = fixture();
  const hub2 = github(again);
  release(again.template, "0.2.0", { "libs/a.ts": TEN({ 1: "two" }) });
  git(hub2.remote, "update-ref", `refs/heads/${BRANCH}`, "main");
  const mine = hub2.person(BRANCH, { "src/mine.ts": "x\n" });
  await assert.rejects(hub2.run(), /commits that are in no update PR/);
  assert.equal(hub2.head(), mine);

  // A person amended the updater's commit: the trailer is still there, the committer is not.
  const third = fixture();
  const hub3 = github(third);
  release(third.template, "0.2.0", { "libs/a.ts": TEN({ 1: "two" }) });
  await hub3.run();
  Object.assign(hub3.state.pulls[0], { state: "closed", head: { sha: hub3.head() } });
  const dir = join(ROOT, `${++count}-amend`);
  git(ROOT, "clone", "-q", "-b", BRANCH, hub3.remote, dir);
  writeFileSync(join(dir, "mine"), "x\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--amend", "--no-edit");
  git(dir, "push", "-qf", "origin", BRANCH);
  const amended = hub3.head();
  release(third.template, "0.3.0", { "libs/a.ts": TEN({ 1: "three" }) });
  await assert.rejects(hub3.run(), /commits that are in no update PR/);
  assert.equal(hub3.head(), amended);
});

test("the updater never closes an open PR, its own or a person's", async () => {
  // The PR was made, but the reply got lost.
  const made = fixture();
  const hub = github(made);
  release(made.template, "0.2.0", { "libs/a.ts": TEN({ 1: "two" }) });
  hub.state.lost["POST /pulls"] = true;
  assert.equal((await hub.run()).action, "create-pull");
  assert.equal(hub.state.pulls[0].state, "open");
  assert.equal((await hub.run()).action, "none");

  // A person opened one from the branch, or sent the updater's PR to another branch.
  for (const change of [{ user: { login: "person" } }, { base: { ref: "other" } }]) {
    Object.assign(hub.state.pulls[0], { user: { login: BOT }, base: { ref: "main" } }, change);
    const writes = hub.state.writes.length;
    await assert.rejects(hub.run(), /is not an update PR into main/);
    assert.equal(hub.state.writes.length, writes);
  }
});

test("a path owned on main counts for an open PR too", async () => {
  const made = fixture();
  const hub = github(made);
  release(made.template, "0.2.0", { "libs/a.ts": TEN({ 1: "two" }) });
  await hub.run();
  // Also for a file that the PR had changed already, and before the next release.
  hub.person("main", { "template-own-paths.json": json({ "libs/old.ts": "ours", "libs/a.ts": "ours" }) });
  assert.equal((await hub.run()).action, "update-pull");
  assert.equal(git(hub.remote, "show", `${BRANCH}:libs/a.ts`), TEN().trim());
  assert.match(hub.state.pulls[0].body, /libs\/a\.ts \(changed in the template; owned/);
  assert.equal((await hub.run()).action, "none");
  // And no more, once main gives one back.
  hub.person("main", { "template-own-paths.json": json({ "libs/old.ts": "ours" }) });
  release(made.template, "0.3.0", { "libs/old.ts": "theirs\n", ".github/ci.yml": TEN({ 1: "three" }) });
  assert.equal((await hub.run()).action, "update-pull");
  assert.equal(git(hub.remote, "show", `${BRANCH}:libs/a.ts`), TEN({ 1: "two" }).trim());
  assert.equal(git(hub.remote, "show", `${BRANCH}:libs/old.ts`), "old");
  assert.equal(git(hub.remote, "show", `${BRANCH}:.github/ci.yml`), TEN({ 1: "three" }).trim());
});

test("a refused call fails with its reason and leaves no branch without a PR", async () => {
  for (const status of [401, 500]) {
    for (const key of ["GET ", "GET /activity", "GET /pulls", "GET /issues", "GET /releases", "POST /pulls", "POST /issues"]) {
      const made = fixture();
      const hub = github(made);
      if (key === "POST /issues") hub.person("main", { "libs/a.ts": TEN({ 1: "ours" }) });
      release(made.template, "0.2.0", { "libs/a.ts": TEN({ 1: "two" }) });
      hub.state.fail[key] = status;
      await assert.rejects(hub.run(), (error) => error instanceof Stop && error.message.includes(`HTTP ${status} no`), key);
      assert.equal(hub.head(), undefined, key);
      assert.equal(hub.state.pulls.length, 0);
    }
  }
  // Not even the clean-up works: the next run replaces the branch.
  const made = fixture();
  const hub = github(made);
  release(made.template, "0.2.0", { "libs/a.ts": TEN({ 1: "two" }) });
  hub.state.fail = { "POST /pulls": 500, [`DELETE /git/refs/heads/${BRANCH}`]: 500 };
  await assert.rejects(hub.run(), /was left as it is/);
  hub.state.fail = {};
  assert.equal((await hub.run()).action, "create-pull");
  assert.equal(hub.state.pulls.length, 1);
});

test("a dry run writes nothing", async () => {
  const made = fixture();
  const hub = github(made);
  release(made.template, "0.2.0", { "libs/a.ts": TEN({ 1: "two" }) });
  assert.equal((await hub.run({ DRY_RUN: "true" })).action, "create-pull");
  assert.deepEqual(hub.state.writes, []);
  assert.equal(hub.head(), undefined);
});

test("audit: only the App's own branch is right, on every page", async () => {
  const entry = (login, ref) => ({ actor: { login }, ref, activity_type: "push", timestamp: "now", before: "a", after: "b" });
  const api = (pages) => async (_, path) => ({
    data: pages[path.includes("page=2") ? 1 : 0],
    link: pages[1] && !path.includes("page=2") ? '<https://api.github.com/repositories/5/activity?page=2>; rel="next"' : "",
  });
  await audit({ api: api([[entry(BOT, `refs/heads/${BRANCH}`), entry("pato", "refs/heads/main")]]), bot: BOT });
  await assert.rejects(audit({ api: api([[], [entry(BOT, "refs/heads/main")]]), bot: BOT }), /push refs\/heads\/main a -> b/);
  await assert.rejects(audit({ api: api([[entry(BOT, "refs/heads/x")]]), bot: BOT }), /refs\/heads\/x/);
});

test("no connection is a clear message, and a long text is cut", async () => {
  const api = client("secret", "o/r", { fetch: async () => { throw new TypeError("fetch failed"); } });
  await assert.rejects(api("GET", "/x"), (e) => e instanceof Stop && /could not be reached/.test(e.message) && !e.message.includes("secret"));
  const target = { version: "1.0.0", sha: "a".repeat(40) };
  const { body } = pullText({ template: "t", from: "b", target, notes: "x".repeat(90_000), manual: Array.from({ length: 3000 }, (_, i) => ({ file: `some/long/path/${i}.ts`, class: "product", change: "M", here: true })) });
  assert.ok(body.length < 65_000);
  assert.ok(body.endsWith(`target=${target.sha} -->`));
  // Cut inside its fence: a code block in the notes never closes it.
  const notes = `\`\`\`\ncode\n\`\`\`\ncloses #12 ${"x".repeat(90_000)}`;
  const cut = pullText({ template: "t", from: "b", target, notes, manual: [] }).body;
  assert.match(cut, /\n````text\n```\ncode\n```\ncloses #12 x+\n\[cut: too long\]\n````\n\n---\n/);
  assert.equal(await publish({ decision: { action: "none" } }), undefined);
});
