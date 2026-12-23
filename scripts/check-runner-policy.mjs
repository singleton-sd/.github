#!/usr/bin/env node
/**
 * Runner policy for private repositories that call security-scan.yml
 * (.github#70). CI in a private repo runs on the self-hosted org runners
 * (singleton-home-1 amd64, or coolify-1's singleton-ci / singleton-ci-docker,
 * .github#120);
 * a job that asks for a GitHub-hosted runner (ubuntu-*, macos-*, windows-*)
 * needs an entry in runner-allowlist.json with a reason.
 *
 * - Public repositories, or an unknown visibility (schedule events): skipped.
 * - With --base-sha (pull requests): a hosted job that is new, or whose
 *   runs-on changed, fails unless allow-listed. A hosted job that is
 *   unchanged since the base is a warning, so existing repos keep working
 *   while they move.
 * - Without --base-sha (pushes): every hosted job that isn't allow-listed is
 *   a warning.
 * - A runs_on or docker_runs_on passed to a shared workflow counts like
 *   runs-on. An expression (${{ ... }}) cannot be read and is a warning.
 * - A job whose if: runs it only in public repositories
 *   (github.event.repository.visibility == 'public', or
 *   format('{0}', github.event.repository.private) == 'false', in an &&
 *   chain) is skipped.
 * - The singleton-release label (.github#183, singleton-sd/engineering#506)
 *   is only for the credential jobs of singleton-sd/.github's own shared
 *   workflows, which route them there themselves. Any job in the caller's
 *   own workflows that names it in runs-on, or passes it in runs_on or
 *   docker_runs_on to a shared workflow, fails: on pull requests and pushes,
 *   new or existing, allow-list or not, and whatever its if: says. The label
 *   is also caught when written literally inside an expression, in a
 *   reusable-workflow input whose name has "run" or "label" in it, or in
 *   the matrix key a runner reads as ${{ matrix.<key> }}. A workflow file
 *   this check cannot parse fails it too. A request with no pool label
 *   ([self-hosted], [linux, arm64], { group: g }, also as a matrix value or a
 *   JSON runs_on) fails the same way, because GitHub may give it any runner
 *   the repository is admitted to. --release-root (the repository root)
 *   adds its workflows to this check whatever --root is. Any label not
 *   written literally in the workflow (vars, inputs, needs outputs,
 *   format()) cannot be seen; such runners stay expression warnings. This
 *   reports a request; it cannot stop the job from running in the same
 *   event. security-scan.yml fails on these errors even with
 *   fail_on_findings: false (releaseCount in --json-out).
 *
 * Usage:
 *   node scripts/check-runner-policy.mjs --root DIR --repo OWNER/NAME
 *     --private true|false|"" [--base-sha SHA] [--allowlist PATH]
 *     [--json-out PATH] [--release-root REPO_ROOT]
 * Exit 0 pass or warnings, 1 errors, 2 usage or parse problem.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { listCallerWorkflowFiles, loadYaml } from "./check-caller-contract.mjs";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ALLOWLIST = join(THIS_DIR, "runner-allowlist.json");
const HOSTED = /^(ubuntu|macos|windows)-/i;
/** True when a value names the singleton-release label as a whole token (not singleton-release[bot]). */
function namesRelease(text) {
  return text.split(/[^A-Za-z0-9_.\-[\]]+/).some((token) => token.toLowerCase() === "singleton-release");
}
// Labels every self-hosted runner can carry: a request made only of these
// names no runner pool.
const GENERIC = new Set(["self-hosted", "linux", "windows", "macos", "x64", "amd64", "arm64", "arm"]);

export function loadAllowlist(path = DEFAULT_ALLOWLIST) {
  const loaded = JSON.parse(readFileSync(path, "utf8"));
  const entries = loaded && Array.isArray(loaded.jobs) ? loaded.jobs : [];
  return entries.map((entry, index) => {
    for (const key of ["repo", "workflow", "job", "reason"]) {
      if (typeof entry[key] !== "string" || entry[key].trim() === "") {
        throw new Error(`runner-allowlist entry ${index} needs a non-empty ${key}`);
      }
    }
    return {
      repo: entry.repo.toLowerCase(),
      workflow: entry.workflow,
      job: entry.job,
      reason: entry.reason,
    };
  });
}

/** Labels of a runs-on value, or null when it is an expression. */
export function runnerLabels(runsOn) {
  let labels;
  if (typeof runsOn === "string") {
    labels = [runsOn];
  } else if (Array.isArray(runsOn)) {
    labels = runsOn;
  } else if (runsOn && typeof runsOn === "object") {
    const raw = runsOn.labels;
    labels = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
  } else {
    return [];
  }
  labels = labels.map(String);
  if (labels.some((label) => label.includes("${{"))) {
    return null;
  }
  return labels;
}

export function isHosted(labels) {
  if (!Array.isArray(labels)) {
    return false;
  }
  const clean = labels.map((label) => label.trim().toLowerCase());
  // An OS label next to self-hosted names a self-hosted pool, not GitHub's.
  return !clean.includes("self-hosted") && clean.some((label) => HOSTED.test(label));
}

/** runs_on passed to a reusable workflow: a JSON label list or one label. */
function withRunsOnLabels(value) {
  if (typeof value !== "string" || value.trim() === "") {
    return [];
  }
  if (value.includes("${{")) {
    return null;
  }
  try {
    const parsed = JSON.parse(value);
    return runnerLabels(parsed);
  } catch {
    return [value.trim()];
  }
}

// A job whose if: can only be true in a public repository never runs here.
// Only forms that stay false when the event has no repository (schedule) count:
// `!github.event.repository.private` is true there, and loose `== false`
// equals null, so neither exempts a job.
const PUBLIC_ONLY = new Set([
  "github.event.repository.visibility == 'public'",
  "format('{0}', github.event.repository.private) == 'false'",
]);

/** True when a job's if: is an && chain with a public-only term and no ||. */
export function publicOnly(condition) {
  if (typeof condition !== "string") {
    return false;
  }
  let text = condition.trim();
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(text);
  if (wrapped) {
    text = wrapped[1].trim();
  }
  if (text.includes("||") || text.includes("${{")) {
    return false;
  }
  return text
    .split("&&")
    .map((term) => term.trim().replace(/\s+/g, " "))
    .some((term) => PUBLIC_ONLY.has(term));
}

function scanJobs(loaded) {
  const jobs = loaded && typeof loaded === "object" ? loaded.jobs : null;
  const hosted = new Map();
  const unreadable = [];
  if (!jobs || typeof jobs !== "object") {
    return { hosted, unreadable };
  }
  for (const [id, job] of Object.entries(jobs)) {
    if (!job || typeof job !== "object" || publicOnly(job.if)) {
      continue;
    }
    let labels = [];
    if ("runs-on" in job) {
      labels = runnerLabels(job["runs-on"]);
    } else if (typeof job.uses === "string" && job.with && typeof job.with === "object") {
      // A shared workflow called with a hosted runs_on or docker_runs_on.
      const plain = withRunsOnLabels(job.with.runs_on);
      const docker = withRunsOnLabels(job.with.docker_runs_on);
      if (plain === null || docker === null) {
        labels = null;
      } else {
        labels = isHosted(plain) ? plain : docker;
      }
    }
    if (labels === null) {
      unreadable.push(id);
    } else if (isHosted(labels)) {
      hosted.set(id, labels.join(","));
    }
  }
  return { hosted, unreadable };
}

/** A runner request read as { labels, group }, or null for an expression. */
function request(value) {
  let parsed = value;
  if (typeof value === "string") {
    if (value.includes("${{")) {
      return null;
    }
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = value;
    }
  }
  const labels = runnerLabels(parsed);
  if (labels === null) {
    return null;
  }
  const group = Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed) && "group" in parsed);
  return { labels, group };
}

/** True when a request names no runner pool: a group alone, or only generic labels. */
function noPool(req) {
  if (!req) {
    return false;
  }
  const clean = req.labels.map((label) => label.trim().toLowerCase()).filter(Boolean);
  if (clean.length === 0) {
    return req.group;
  }
  return clean.every((label) => GENERIC.has(label));
}

/**
 * Runner requests a matrix can produce for one runner value. Only a value,
 * or one label of it, that is exactly ${{ matrix.<key> }} (or
 * ${{ fromJSON(matrix.<key>) }}) is read: each row and include value of that
 * key (not exclude), joined with the literal labels around it. Any other
 * use of the matrix stays an expression this check cannot read.
 */
function matrixRequests(value, strategy) {
  const matrix = strategy && typeof strategy === "object" ? strategy.matrix : null;
  if (!matrix || typeof matrix !== "object") {
    return [];
  }
  const whole = /^\$\{\{\s*(?:fromjson\(\s*)?matrix\.([A-Za-z0-9_-]+)\s*\)?\s*\}\}$/i;
  let parsed = value;
  if (typeof value === "string" && !whole.test(value.trim())) {
    try {
      parsed = JSON.parse(value);
    } catch {
      return [];
    }
  }
  let labels;
  let group = false;
  if (typeof parsed === "string") {
    labels = [parsed];
  } else if (Array.isArray(parsed)) {
    labels = parsed;
  } else if (parsed && typeof parsed === "object") {
    group = "group" in parsed;
    labels = typeof parsed.labels === "string" ? [parsed.labels] : Array.isArray(parsed.labels) ? parsed.labels : [];
  } else {
    return [];
  }
  labels = labels.map((label) => String(label).trim());
  const keys = labels.map((label) => whole.exec(label)?.[1]).filter(Boolean);
  const rest = labels.filter((label) => !label.includes("${{"));
  // Another expression among the labels: not readable.
  if (keys.length !== 1 || labels.length !== rest.length + 1) {
    return [];
  }
  // Context properties are case-insensitive: matrix.OS reads the os key.
  const want = keys[0].toLowerCase();
  const pick = (object) => Object.keys(object).filter((name) => name.toLowerCase() === want).map((name) => object[name]);
  const values = pick(matrix).flatMap((list) => (Array.isArray(list) ? list : []));
  for (const entry of Array.isArray(matrix.include) ? matrix.include : []) {
    if (entry && typeof entry === "object") {
      values.push(...pick(entry));
    }
  }
  const out = [];
  for (const candidate of values) {
    const req = request(candidate);
    if (req) {
      out.push({ labels: [...rest, ...req.labels], group: group || req.group });
    }
  }
  return out;
}

/**
 * Jobs that could reach the singleton-release runner (.github#183), each with
 * where and why: they name its label (in runs-on, runs_on, docker_runs_on, a
 * reusable-workflow input named like a runner input, or the matrix key a
 * runner reads), or they ask for a runner with no pool label at all
 * ([self-hosted, linux, arm64], [linux], { group: g }, also from the matrix
 * keys a runner reads, a JSON runs_on/docker_runs_on, or a reusable-workflow
 * input whose name has "run" or "label" in it), which GitHub may give any
 * runner the repository is admitted to.
 */
export function releaseJobs(loaded) {
  const jobs = loaded && typeof loaded === "object" ? loaded.jobs : null;
  const found = [];
  if (!jobs || typeof jobs !== "object") {
    return found;
  }
  const text = (value) => (typeof value === "string" ? value : (JSON.stringify(value) ?? ""));
  for (const [id, job] of Object.entries(jobs)) {
    if (!job || typeof job !== "object") {
      continue;
    }
    const withs = job.with && typeof job.with === "object" ? job.with : {};
    const fields = [
      ["runs-on", job["runs-on"]],
      ["with.runs_on", withs.runs_on],
      ["with.docker_runs_on", withs.docker_runs_on],
    ].filter(([, value]) => value !== undefined && value !== null && value !== "");
    // Inputs of a reusable-workflow call that look like a runner request
    // (any other input, such as an App slug, is not read).
    if (typeof job.uses === "string") {
      for (const [key, value] of Object.entries(withs)) {
        if (key !== "runs_on" && key !== "docker_runs_on" && /run|label/i.test(key)) {
          fields.push([`with.${key}`, value]);
        }
      }
    }
    const named = fields.filter(([, value]) => namesRelease(text(value))).map(([name]) => name);
    const fromMatrix = fields.flatMap(([, value]) => matrixRequests(value, job.strategy));
    if (fromMatrix.some((req) => namesRelease(text(req.labels)))) {
      named.push("strategy");
    }
    if (named.length) {
      found.push({ id, where: named.join(", "), why: "label" });
      continue;
    }
    const open = fields.filter(([, value]) => noPool(request(value))).map(([name]) => name);
    if (fromMatrix.some(noPool)) {
      open.push("strategy");
    }
    if (open.length) {
      found.push({ id, where: open.join(", "), why: "no-pool" });
    }
  }
  return found;
}

function allowed(allowlist, repo, workflow, job) {
  const want = repo.toLowerCase();
  return allowlist.find(
    (entry) =>
      (entry.repo === want || entry.repo === "*") &&
      entry.workflow === workflow &&
      entry.job === job,
  );
}

function baseFile(root, file, baseSha) {
  const commit = spawnSync("git", ["-C", root, "cat-file", "-e", `${baseSha}^{commit}`], {
    encoding: "utf8",
  });
  const prefix = spawnSync("git", ["-C", root, "rev-parse", "--show-prefix"], {
    encoding: "utf8",
  });
  if (commit.status !== 0 || prefix.status !== 0) {
    return { ok: false };
  }
  const rel = `${prefix.stdout.trim()}${relative(root, file).split("\\").join("/")}`;
  const shown = spawnSync("git", ["-C", root, "show", `${baseSha}:${rel}`], {
    encoding: "utf8",
  });
  if (shown.status !== 0) {
    // Missing at the base: a new file, so every hosted job in it is new.
    return { ok: true, text: "" };
  }
  return { ok: true, text: shown.stdout };
}

export function checkRunnerPolicy(root, options = {}) {
  const repo = String(options.repo || "");
  const isPrivate = String(options.private || "") === "true";
  const baseSha = String(options.baseSha || "");
  const allowlist = options.allowlist || loadAllowlist();
  const result = { skipped: "", errors: [], warnings: [], allowed: [], release: 0 };
  if (!isPrivate) {
    result.skipped = "not a private repository (or visibility unknown)";
    return result;
  }
  // .github#183: every caller workflow, under the scan root and under the
  // repository root (where GitHub runs them), whatever working_directory says.
  const releaseRoot = String(options.releaseRoot || "") || root;
  const seen = new Set();
  for (const [base, file] of [
    ...listCallerWorkflowFiles(root).map((file) => [root, file]),
    ...listCallerWorkflowFiles(releaseRoot).map((file) => [releaseRoot, file]),
  ]) {
    const key = resolve(file);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const rel = relative(base, file);
    let loaded;
    try {
      loaded = loadYaml(readFileSync(file, "utf8"));
    } catch {
      // Fail closed: a file this check cannot read cannot be cleared.
      result.errors.push(`${rel}: cannot be read, so the singleton-release runner check (.github#183) cannot clear it`);
      result.release += 1;
      continue;
    }
    for (const { id, where, why } of releaseJobs(loaded)) {
      const what =
        why === "label"
          ? `asks for the singleton-release runner (${where})`
          : `asks for a runner with no pool label (${where}), so it could land on the singleton-release runner`;
      result.errors.push(
        `${rel}: job ${id} ${what}. That runner is only for the credential jobs of singleton-sd/.github's ` +
          `shared workflows (.github#183, singleton-sd/engineering#506); use ` +
          `[self-hosted, linux, amd64, singleton-home-1], or call the shared workflow without that runner`,
      );
      result.release += 1;
    }
  }
  for (const file of listCallerWorkflowFiles(root)) {
    const rel = relative(root, file);
    const workflow = basename(file);
    let loaded;
    try {
      loaded = loadYaml(readFileSync(file, "utf8"));
    } catch (error) {
      result.errors.push(`${rel}: YAML parse error (line ${error.line || 0})`);
      continue;
    }
    const { hosted: now, unreadable } = scanJobs(loaded);
    for (const job of unreadable) {
      result.warnings.push(`${rel}: job ${job} sets its runner with an expression, which this check cannot read`);
    }
    if (now.size === 0) {
      continue;
    }
    let before = null;
    if (baseSha) {
      const base = baseFile(root, file, baseSha);
      if (!base.ok) {
        result.errors.push(`${rel}: cannot read the base commit ${baseSha}`);
        continue;
      }
      try {
        before = base.text ? scanJobs(loadYaml(base.text)).hosted : new Map();
      } catch {
        before = new Map();
      }
    }
    for (const [job, labels] of now) {
      const entry = allowed(allowlist, repo, workflow, job);
      if (entry) {
        result.allowed.push(`${rel}: job ${job} (${labels}) allow-listed: ${entry.reason}`);
        continue;
      }
      const message =
        `${rel}: job ${job} runs on GitHub-hosted ${labels}; use ` +
        `[self-hosted, linux, amd64, singleton-home-1] or add it to ` +
        `singleton-sd/.github scripts/runner-allowlist.json with a reason`;
      // Only a job that was not hosted at the base fails; an image bump on a
      // job that was already hosted stays a warning.
      if (before && !before.has(job)) {
        result.errors.push(message);
      } else {
        result.warnings.push(`${message} (existing job)`);
      }
    }
  }
  return result;
}

function parseArgs(argv) {
  const args = { root: ".", repo: "", private: "", baseSha: "", allowlist: "", jsonOut: "", releaseRoot: "" };
  const keys = {
    "--root": "root",
    "--repo": "repo",
    "--private": "private",
    "--base-sha": "baseSha",
    "--allowlist": "allowlist",
    "--release-root": "releaseRoot",
    "--json-out": "jsonOut",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const key = keys[argv[i]];
    if (!key || i + 1 >= argv.length) {
      throw new Error(`unknown or incomplete argument: ${argv[i]}`);
    }
    args[key] = argv[i + 1];
    i += 1;
  }
  return args;
}

export function main(argv = process.argv.slice(2)) {
  let args;
  let result;
  try {
    args = parseArgs(argv);
    const allowlist = loadAllowlist(args.allowlist || DEFAULT_ALLOWLIST);
    result = checkRunnerPolicy(args.root, { ...args, allowlist });
  } catch (error) {
    console.error(`runner-policy: ${error.message}`);
    return 2;
  }
  if (result.skipped) {
    console.log(`runner-policy: skipped, ${result.skipped}`);
  }
  for (const line of result.allowed) {
    console.log(`OK ${line}`);
  }
  for (const line of result.warnings) {
    console.log(`::warning::${line}`);
  }
  for (const line of result.errors) {
    console.log(`::error::${line}`);
  }
  if (args.jsonOut) {
    writeFileSync(
      args.jsonOut,
      JSON.stringify({
        skipped: result.skipped,
        errorCount: result.errors.length,
        warningCount: result.warnings.length,
        releaseCount: result.release,
      }),
    );
  }
  return result.errors.length ? 1 : 0;
}

function isMain() {
  try {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch {
    return false;
  }
}

if (isMain()) {
  process.exit(main());
}
