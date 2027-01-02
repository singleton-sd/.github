#!/usr/bin/env node
/**
 * Merge a newer release of a template into a repo made from it (.github#550).
 * Started from `template:update` of singleton-sd/marketing-template.
 *
 * Usage, in a clean checkout of the repo:
 *   node <path to singleton-sd/.github>/scripts/template-update.mjs \
 *     --template nest-service-template [--to 1.2.3] [--check | --markers]
 *
 * It changes the working tree and commits nothing. --check only reports.
 * On a conflict it changes nothing, unless --markers is given: then it takes
 * everything that merges, and leaves conflict markers for a person to solve.
 * app-template-update.yml uses the functions below and never the working tree.
 *
 * - The base is the commit in .template-version, the target the newest
 *   vX.Y.Z tag. Only what the template changed between the two is merged.
 * - template-paths.json of the target release gives each file a class
 *   (docs/template-update.md). Only `template` files are merged.
 * - template-own-paths.json of the repo names more paths that the repo owns.
 * - When both sides changed the same place, nothing is changed.
 * - Each path is merged on its own, never as part of a tree: git's tree merge
 *   follows renames, and would edit product files that started as a copy.
 * It runs git only, never code of the repo or of the template.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { runDirectly } from "./run-directly.mjs";

export const TEMPLATES = ["nest-service-template", "react-app-template"];
export const VERSION_FILE = ".template-version";
export const PATHS_FILE = "template-paths.json";
export const OWN_FILE = "template-own-paths.json";
const CLASSES = ["template", "product", "shared", "template-only", "generated", "synced"];
const SHA = /^[0-9a-f]{40}$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** A problem that the person who reads the message can solve. */
export class Stop extends Error {}

export function run(args, options = {}) {
  return spawnSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...options });
}

export function git(args, options) {
  const { status, stdout, stderr, error } = run(args, options);
  if (status !== 0) throw new Stop(`git ${args.join(" ").slice(0, 200)} failed\n${stderr ?? error?.message ?? ""}`);
  return stdout;
}

const split = (text, separator = "\n") => text.split(separator).filter(Boolean);

export function compare(a, b) {
  const [x, y] = [a, b].map((version) => version.split(".").map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/**
 * The value for a file: its own entry, or the one of the nearest folder
 * (a key that ends in "/") that has one. Undefined when there is none.
 */
export function lookup(paths, file) {
  let key = file;
  while (key && !Object.hasOwn(paths, key)) key = key.replace(/[^/]*\/?$/, "");
  return key ? paths[key] : undefined;
}

/** A file of a commit, or undefined when the commit doesn't have it. */
function readFile(gitDir, commit, path, env) {
  const { status, stdout } = run([`--git-dir=${gitDir}`, "cat-file", "blob", `${commit}:${path}`], { env });
  return status === 0 ? stdout : undefined;
}

function parseMap(text, name, valid) {
  let map;
  try {
    map = JSON.parse(text);
  } catch (error) {
    throw new Stop(`${name} is not valid JSON: ${error.message}`);
  }
  if (!map || typeof map !== "object" || Array.isArray(map)) throw new Stop(`${name} must be a JSON object.`);
  for (const [path, value] of Object.entries(map)) {
    if (path.replace(/\/$/, "").split("/").some((part) => ["", ".", ".."].includes(part))) {
      throw new Stop(`${name}: "${path}" is not a plain path from the root of the repo.`);
    }
    if (path.includes("*")) throw new Stop(`${name}: "${path}" has a *, but only plain paths and folders ("apps/") work.`);
    const problem = valid(value);
    if (problem) throw new Stop(`${name}: "${path}" ${problem}`);
  }
  return map;
}

const parsePaths = (text) =>
  parseMap(text, `${PATHS_FILE} of the template`, (value) =>
    CLASSES.includes(value) ? "" : `has the unknown class ${JSON.stringify(value)}.`,
  );
export const parseOwn = (text) =>
  parseMap(text, OWN_FILE, (value) =>
    typeof value === "string" && value.trim() ? "" : "needs a reason: a short text that says why the repo owns it.",
  );

/** A folder without its slash, or a file with one, would match nothing. */
function checkSlashes(map, name, trees) {
  for (const path of Object.keys(map)) {
    const plain = path.replace(/\/$/, "");
    const folder = trees.some((files) => [...files.keys()].some((file) => file.startsWith(`${plain}/`)));
    const file = trees.some((files) => files.has(plain));
    if (path === plain && folder && !file) throw new Stop(`${name}: "${path}" is a folder. Write it as "${path}/".`);
    if (path !== plain && file && !folder) throw new Stop(`${name}: "${path}" is a file. Write it as "${plain}".`);
  }
}

/** Clone the template, bare, into a new folder below `temp`. */
export function cloneTemplate(url, temp) {
  const clone = join(temp, "template.git");
  const { status, stderr } = run(["clone", "--quiet", "--bare", "--", url, clone], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (status !== 0) throw new Stop(`Cannot read the template at ${url}.\n${stderr}`);
  return clone;
}

/** The releases (X.Y.Z) of the template, oldest first. A tag that is not on its default branch is none. */
export const releasesOf = (clone) =>
  split(git([`--git-dir=${clone}`, "tag", "--merged", "HEAD", "--list", "v*"]))
    .map((tag) => tag.slice(1))
    .filter((version) => VERSION.test(version))
    .sort(compare);

/** The environment in which git, run on the clone, also sees the repo's objects. */
export function withObjects(repo) {
  const objects = git(["-C", repo, "rev-parse", "--git-path", "objects"]).replace(/\r?\n$/, "");
  return { ...process.env, GIT_ALTERNATE_OBJECT_DIRECTORIES: resolve(repo, objects) };
}

/** The template commit in .template-version of a commit of the repo. */
export function baseOf({ clone, env }, commit) {
  const text = (readFile(clone, commit, VERSION_FILE, env) ?? "").trim();
  if (!SHA.test(text)) {
    throw new Stop(
      `${VERSION_FILE} must hold the 40-character commit SHA of the template that this repo was made from or last updated to (got ${JSON.stringify(text.slice(0, 60))}).`,
    );
  }
  if (run([`--git-dir=${clone}`, "cat-file", "-e", `${text}^{commit}`]).status !== 0) {
    throw new Stop(`${VERSION_FILE} holds ${text}, which is not a commit of the template.`);
  }
  return text;
}

export const isAncestor = (clone, a, b) =>
  run([`--git-dir=${clone}`, "merge-base", "--is-ancestor", a, b]).status === 0;

/**
 * What an update of `commit` of `repo` would do. Writes objects into the
 * clone only. Returns {status, base, target: {version, sha}, ...}:
 *   current   nothing newer
 *   conflict  {conflicts}: the template's files that both sides changed in one
 *             place
 *   update    {tree}: the merged tree, with the new .template-version
 * `manual` lists what the template changed outside the merged files, and every
 * file that an update adds outside them or removes. `unused` lists the own paths
 * that match no file. With `markers`, a conflict has a {tree} too: all that
 * merges, and conflict markers in the text files that don't.
 */
export function plan({ clone, repo, commit, to, markers = false }) {
  const env = withObjects(repo);
  const template = (args, options) => git([`--git-dir=${clone}`, ...args], { env, ...options });
  const source = { clone, env };
  const site = template(["rev-parse", "--verify", `${commit}^{commit}`]).trim();
  const base = baseOf(source, site);

  const releases = releasesOf(clone);
  const version = to?.replace(/^v/, "") ?? releases.at(-1);
  if (!version) throw new Stop("The template has no release yet.");
  if (!releases.includes(version)) throw new Stop(`The template has no release ${version}.`);
  const sha = template(["rev-parse", "--verify", `refs/tags/v${version}^{commit}`]).trim();
  const target = { version, sha };
  if (isAncestor(clone, sha, base)) return { status: "current", base, target, manual: [], unused: [] };
  if (!isAncestor(clone, base, sha)) {
    throw new Stop(`The commit in ${VERSION_FILE} (${base}) is not part of the history of v${version}.`);
  }

  const newText = readFile(clone, sha, PATHS_FILE, env);
  if (newText === undefined) throw new Stop(`v${version} of the template has no ${PATHS_FILE}.`);
  const newPaths = parsePaths(newText);
  const oldText = readFile(clone, base, PATHS_FILE, env);
  let oldPaths = newPaths;
  try {
    if (oldText !== undefined) oldPaths = parsePaths(oldText);
  } catch {} // A broken list in an old release must not block every later one.
  const [old, next, here] = [base, sha, site].map((from) => filesOf(template(["ls-tree", "-r", "-z", from])));
  const own = parseOwn(readFile(clone, site, OWN_FILE, env) ?? "{}");
  checkSlashes(newPaths, `${PATHS_FILE} of the template`, [next]);
  checkSlashes(own, OWN_FILE, [old, next, here]);
  const known = [old, next, here].flatMap((files) => [...files.keys()]);
  const unused = Object.keys(own).filter((path) => !known.some((file) => file === path || (path.endsWith("/") && file.startsWith(path))));
  const classOf = (file) => {
    // The repo's own two files are never merged, whatever the template says.
    if (file === VERSION_FILE) return "synced";
    if (file === OWN_FILE || lookup(own, file) !== undefined) return "own";
    return lookup(next.has(file) ? newPaths : oldPaths, file) ?? "template";
  };

  const manual = [];
  const conflicts = new Map(); // path -> what there is to solve
  const writes = new Map(); // path -> the new {mode, oid}, or undefined to remove it
  for (const file of [...new Set([...old.keys(), ...next.keys()])].sort()) {
    const [was, now, ours] = [old, next, here].map((files) => files.get(file));
    const kind = classOf(file);
    const oldKind = lookup(oldPaths, file) ?? "template";
    const wasTemplate = oldKind === "template";
    const note = (effect) =>
      manual.push({ file, class: kind, change: now ? (was ? "M" : "A") : "D", here: Boolean(ours), effect });
    // A file that is template-only from now on is removed from the repo.
    if (kind === "template" || (kind === "template-only" && wasTemplate)) {
      const theirs = kind === "template" ? now : undefined;
      if (was && theirs && !ours && !wasTemplate) {
        // Of use in the template only until now: this repo never had it.
        const add = oldKind === "template-only";
        if (add) writes.set(file, theirs);
        // The repo dropped it while it was not the template's: no conflict.
        if (add || !same(was, theirs)) note(add ? "added" : undefined);
        continue;
      }
      if (same(was, theirs) || same(ours, theirs)) continue;
      if (same(ours, was)) {
        writes.set(file, theirs);
        if (!theirs) note("removed");
      } else {
        const merged = theirs && ours && mergeFile({ template, was, ours, theirs });
        if (merged) writes.set(file, { mode: merged.mode, oid: merged.oid });
        if (!theirs) conflicts.set(file, "deleted in the template, changed here");
        else if (!ours) conflicts.set(file, "changed in the template, moved or deleted here");
        else if (!merged) conflicts.set(file, "both sides changed it; no markers, this repo's version stays");
        else if (merged.conflict) conflicts.set(file, "both sides changed the same lines");
      }
    } else if (["product", "shared", "generated", "own"].includes(kind)) {
      // New for this repo: merged files may need it, and there is nothing to overwrite.
      const add = now && !ours && (!was || oldKind === "template-only") && ["shared", "generated"].includes(kind);
      if (!add && same(was, now)) continue;
      if (add) writes.set(file, now);
      // Deleted there and not here: nothing to look at.
      if (now || ours) note(add ? "added" : undefined);
    }
  }

  // A new file can't be where the repo has a folder, or below one of its files.
  const result = new Map([...new Map([...here, ...writes])].filter(([, entry]) => entry));
  const folders = new Set([...result.keys()].flatMap(parents));
  for (const [file, entry] of writes) {
    if (!entry || !(folders.has(file) || parents(file).some((folder) => result.has(folder)))) continue;
    conflicts.set(file, "a file here is where the template has a folder, or the other way round");
    writes.delete(file);
  }
  const status = conflicts.size > 0 ? "conflict" : "update";
  const plan = { status, base, target, manual, unused, ...(conflicts.size > 0 ? { conflicts: [...conflicts].map(([file, why]) => `${file} (${why})`).sort() } : {}) };
  if (status === "conflict" && !markers) return plan;

  const blob = template(["hash-object", "-w", "--stdin"], { input: `${sha}\n` }).trim();
  writes.set(VERSION_FILE, { mode: "100644", oid: blob });
  const temp = mkdtempSync(join(tmpdir(), "template-index-"));
  try {
    const options = { env: { ...env, GIT_INDEX_FILE: join(temp, "index") } };
    template(["read-tree", site], options);
    // Removals first, so that a folder can take the place of a file.
    const input = [...writes]
      .sort(([, a], [, b]) => Boolean(a) - Boolean(b))
      .map(([file, entry]) => `${entry ? `${entry.mode} ${entry.oid}` : `0 ${"0".repeat(40)}`}\t${file}\0`)
      .join("");
    template(["update-index", "-z", "--index-info"], { ...options, input });
    return { ...plan, tree: template(["write-tree"], options).trim() };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** path -> {mode, oid} of `git ls-tree -r -z`. */
const filesOf = (text) =>
  new Map(
    split(text, "\0").map((entry) => {
      const [mode, , oid] = entry.split("\t", 1)[0].split(" ");
      return [entry.slice(entry.indexOf("\t") + 1), { mode, oid }];
    }),
  );
const same = (a, b) => a?.mode === b?.mode && a?.oid === b?.oid;
/** Every folder above a file: a/b/c.ts -> a/b, a. */
function parents(file) {
  const parts = file.split("/").slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

/**
 * Three-way merge of one file. {conflict: true} when both sides changed the same
 * place: the text then has markers. Undefined when it has no lines to merge.
 * `was` is missing when both sides added the file.
 */
function mergeFile({ template, was, ours, theirs }) {
  const pick = (key) => {
    if (theirs[key] === was?.[key] || theirs[key] === ours[key]) return ours[key];
    return was && ours[key] === was[key] ? theirs[key] : undefined;
  };
  const mode = pick("mode");
  const oid = pick("oid");
  if (!mode) return undefined;
  if (oid) return { mode, oid };
  // Only text files have lines: no symlink and no submodule.
  if (![was ?? ours, ours, theirs].every((entry) => entry.mode.startsWith("100"))) return undefined;
  const temp = mkdtempSync(join(tmpdir(), "template-merge-"));
  try {
    const files = [ours, was, theirs].map((entry, i) => {
      const path = join(temp, String(i));
      // Bytes, because a file may not be UTF-8.
      writeFileSync(path, entry ? template(["cat-file", "blob", entry.oid], { encoding: "buffer" }) : "");
      return path;
    });
    // The exit code is the number of conflicts, or 128 and more for an error such as a binary file.
    const labels = ["this repo", "template before", "template now"].flatMap((label) => ["-L", label]);
    const { status, stdout } = run(["merge-file", "-p", "--quiet", "--diff3", ...labels, ...files], { cwd: temp, encoding: "buffer" });
    if (status === null || status > 127) return undefined;
    // Added on both sides, and one of them is empty: git sees no conflict.
    if (!was && status === 0) return undefined;
    return { mode, conflict: status > 0, oid: template(["hash-object", "-w", "--stdin"], { input: stdout }).trim() };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

const LABELS = {
  template: "a template file",
  "template-only": "of use in the template only",
  product: "belongs to the product",
  shared: "shared: copy what the repo needs",
  generated: "generated: run its generator again",
  own: `owned by this repo (${OWN_FILE})`,
};
/** One line for an entry of `manual`. */
export function describe({ file, change, class: kind, here, effect }) {
  const what = {
    added: "new in the template: an update adds it",
    removed: "an update removes it",
  }[effect] ?? (change === "D" ? "deleted in the template" : here ? "changed in the template" : "not in this repo");
  return `${file} (${what}; ${LABELS[kind]})`;
}

/** Put the planned tree into the working tree, without staging it. */
function apply({ clone, repo, commit, tree }) {
  // Bytes, because a file may not be UTF-8.
  const patch = git(
    [
      ...[`--git-dir=${clone}`, "diff", "--binary", "--full-index", "--unified=3", "--no-renames", "--no-color"],
      ...["--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", `${commit}^{tree}`, tree],
    ],
    { env: withObjects(repo), encoding: "buffer" },
  );
  if (patch.length === 0) return;
  try {
    git(["-C", repo, "apply", "--whitespace=nowarn"], { input: patch });
  } catch (error) {
    throw new Stop(`Nothing was changed. Is a file that git ignores in the way? Move it, and run this again.\n${error.message}`);
  }
}

export function main(argv = process.argv.slice(2), { log = console.log, cwd = process.cwd() } = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      template: { type: "string" },
      to: { type: "string" },
      check: { type: "boolean", default: false },
      markers: { type: "boolean", default: false },
      "template-url": { type: "string" },
    },
  });
  if (!TEMPLATES.includes(values.template)) throw new Stop(`--template must be one of: ${TEMPLATES.join(", ")}.`);
  const repo = git(["-C", cwd, "rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "");
  if (git(["-C", repo, "status", "--porcelain"])) throw new Stop("Commit or stash your changes first.");
  const commit = git(["-C", repo, "rev-parse", "HEAD"]).trim();
  const temp = mkdtempSync(join(tmpdir(), "template-update-"));
  try {
    const clone = cloneTemplate(values["template-url"] ?? `https://github.com/singleton-sd/${values.template}.git`, temp);
    const result = plan({ clone, repo, commit, to: values.to, markers: values.markers });
    const { status, target, conflicts, manual, unused } = result;
    if (status === "current") {
      log(`Nothing to update: this repo already has ${values.template} v${target.version}.`);
      return status;
    }
    if (status === "conflict") {
      const write = values.markers && !values.check;
      if (write) apply({ clone, repo, commit, tree: result.tree });
      log(`${write ? `Took everything of v${target.version} that merges. Solve these files before you commit:` : `Nothing was changed. These files conflict with ${values.template} v${target.version}:`}`);
      for (const file of conflicts) log(`  ${file}`);
      log(`The template's version of a file: https://github.com/singleton-sd/${values.template}/blob/v${target.version}/<file>`);
    } else {
      if (!values.check) apply({ clone, repo, commit, tree: result.tree });
      log(`${values.check ? "Can update" : "Updated"} the template files from ${result.base.slice(0, 7)} to v${target.version}, without a conflict.`);
    }
    if (manual.length > 0) {
      log("\nThe template also changed these files. This repo's versions stay, except where it says so:");
      for (const entry of manual) log(`  ${describe(entry)}`);
    }
    if (unused.length > 0) log(`\n${OWN_FILE} names paths that match no file: ${unused.join(", ")}`);
    return status;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (runDirectly(import.meta.url)) {
  try {
    if (main() === "conflict") process.exitCode = 2;
  } catch (error) {
    if (!(error instanceof Stop) && !error.code?.startsWith("ERR_PARSE_ARGS")) throw error;
    console.error(error.message.trim());
    process.exitCode = 1;
  }
}
