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
 * - A runs_on, docker_runs_on or sync_runs_on passed to a shared workflow
 *   counts like runs-on. An expression (${{ ... }}) cannot be read and is a warning.
 * - A job whose if: runs it only in public repositories
 *   (github.event.repository.visibility == 'public', or
 *   format('{0}', github.event.repository.private) == 'false', in an &&
 *   chain) is skipped.
 * - The singleton-release label (.github#183, singleton-sd/engineering#506)
 *   is only for the credential jobs of singleton-sd/.github's own shared
 *   workflows, which route them there themselves. Any job in the caller's
 *   own workflows that names it in runs-on, or passes it in a runner
 *   input of a shared workflow, fails: on pull requests and pushes,
 *   new or existing, allow-list or not, and whatever its if: says. The label
 *   is also caught when written literally inside an expression, in a
 *   reusable-workflow input named like runs_on, runner or labels, or in
 *   the matrix key a runner reads as ${{ matrix.<key> }}. Anything it cannot
 *   resolve exactly (an expression from inputs, needs or fromJSON, a
 *   dynamic matrix, a file it cannot parse) is a warning, never this error,
 *   unless the value literally contains the label. A request with no pool label
 *   ([self-hosted], [linux, arm64], also as a matrix value or a JSON
 *   runs_on; a runner group is a pool) fails the same way, because GitHub may give it any runner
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
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { listCallerWorkflowFiles, loadYaml } from "./check-caller-contract.mjs";
import { endWith } from "./end-with.mjs";
import { runDirectly } from "./run-directly.mjs";
import { errorText, escapeData, printable } from "./workflow-command.mjs";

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

// The inputs by which a caller picks a runner of singleton-sd/.github's shared
// workflows. Add a new one here; scripts/check-runner-policy.test.mjs fails
// for a *runs_on input that is missing.
export const SHARED_RUNNER_INPUTS = ["runs_on", "docker_runs_on", "sync_runs_on"];
// *runs_on inputs that are not this job's runner. db-deploy-gate.yml's
// migrate_runs_on is the caller's DB_MIGRATE_RUNS_ON (labels for db-migrate
// later), not where the gate jobs run (.github#530).
export const NOT_RUNNER_INPUTS = new Set(["migrate_runs_on"]);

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
      // A shared workflow called with a hosted runner input. One that cannot be
      // read never hides a hosted one, and is reported beside it.
      const each = SHARED_RUNNER_INPUTS.map((key) => withRunsOnLabels(job.with[key]));
      labels = each.find((value) => value !== null && isHosted(value)) ?? [];
      if (each.includes(null)) {
        unreadable.push(id);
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

/** The group of a runs-on object: its name, "" for none, or null for an expression. */
function groupOf(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.group === undefined || parsed.group === null) {
    return "";
  }
  if (typeof parsed.group === "object") {
    return null;
  }
  const group = String(parsed.group).trim();
  return group.includes("${{") ? null : group;
}

function safeJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/**
 * A runner request read as { labels, group }, or null for an expression.
 * A string is parsed as JSON only when `json` is set (a shared workflow's
 * runs_on, an input, or fromJSON()); a plain runs-on string is one label.
 * With `json: "strict"` a string that is not JSON gives null (fromJSON would
 * fail at run time, so the check cannot say what runs).
 */
function request(value, json = true) {
  if (json === "strict" && typeof value !== "string") {
    return null; // fromJSON() of a non-string fails at run time
  }
  let parsed = value;
  if (typeof value === "string") {
    if (value.includes("${{")) {
      return null;
    }
    if (json) {
      try {
        parsed = JSON.parse(value);
      } catch {
        if (json === "strict") {
          return null;
        }
        parsed = value;
      }
    }
  }
  const labels = runnerLabels(parsed);
  const group = groupOf(parsed);
  if (labels === null || group === null) {
    return null;
  }
  return { labels, group };
}

/**
 * True when a request names no runner pool: only generic labels. A runner
 * group is a pool (its jobs go only to its runners); a group whose name is
 * the label is caught as naming it.
 */
function noPool(req) {
  if (!req || req.group) {
    return false;
  }
  const clean = req.labels.map((label) => label.trim().toLowerCase()).filter(Boolean);
  return clean.length > 0 && clean.every((label) => GENERIC.has(label));
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** A combination's value for a matrix key; context properties are case-insensitive. */
function matrixValue(combo, key) {
  const want = key.toLowerCase();
  const name = Object.keys(combo).find((k) => k.toLowerCase() === want);
  return name === undefined ? undefined : combo[name];
}

/**
 * The combinations GitHub runs for a matrix, or null when any part of it is
 * an expression. Original combinations are the product of the base keys,
 * minus those an exclude row matches. Each include row is added to every
 * original combination whose original values it does not overwrite; when it
 * fits none, it becomes a combination of its own.
 */
export function expandMatrix(matrix) {
  if (!matrix || typeof matrix !== "object" || Array.isArray(matrix)) {
    return null;
  }
  const base = [];
  for (const [name, values] of Object.entries(matrix)) {
    if (name === "include" || name === "exclude") {
      if (values !== undefined && values !== null && !Array.isArray(values)) {
        return null;
      }
      continue;
    }
    if (!Array.isArray(values)) {
      return null;
    }
    base.push([name, values]);
  }
  const rows = (name) => (Array.isArray(matrix[name]) ? matrix[name] : []).filter((row) => row && typeof row === "object");
  let originals = base.length ? [{}] : [];
  for (const [name, values] of base) {
    originals = originals.flatMap((combo) => values.map((value) => ({ ...combo, [name]: value })));
  }
  originals = originals.filter(
    (combo) => !rows("exclude").some((row) => Object.entries(row).every(([k, v]) => same(combo[k], v))),
  );
  const baseNames = new Set(base.map(([name]) => name));
  const extra = [];
  for (const row of rows("include")) {
    const fits = originals.filter((combo) =>
      Object.entries(row).every(([k, v]) => !baseNames.has(k) || same(combo[k], v)),
    );
    for (const combo of fits) {
      Object.assign(combo, row);
    }
    if (fits.length === 0) {
      extra.push({ ...row });
    }
  }
  const all = [...originals, ...extra];
  return all.length ? all : [{}];
}

/**
 * Runner requests a matrix job can make, one per combination, when its
 * runner reads the matrix only through values (or labels, or a group) that
 * are exactly ${{ matrix.<key> }} or ${{ fromJSON(matrix.<key>) }}, and the
 * matrix holds no expression anywhere. [] when the value reads no matrix;
 * null when it does but cannot be resolved exactly (the caller warns).
 */
function matrixRequests(value, strategy, json = true) {
  const whole = /^\$\{\{\s*(?:fromjson\(\s*)?matrix\.([A-Za-z0-9_-]+)\s*\)?\s*\}\}$/i;
  const raw = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  if (!/matrix\./i.test(raw)) {
    return [];
  }
  const matrix = strategy && typeof strategy === "object" ? strategy.matrix : null;
  if ((JSON.stringify(matrix) ?? "").includes("${{")) {
    return null;
  }
  const combos = expandMatrix(matrix);
  if (!combos) {
    return null;
  }
  if (typeof value === "string" && whole.test(value.trim())) {
    const key = whole.exec(value.trim())[1];
    // A key some combination does not define gives '', whose effect on the
    // runner is not certain: null (a warning). Without fromJSON() a string
    // value is one label; with it, a value that is not a JSON string fails
    // at run time: null too.
    if (combos.some((combo) => matrixValue(combo, key) === undefined)) {
      return null;
    }
    const viaJson = /fromjson\(/i.test(value) || json === "strict";
    const out = combos.map((combo) => request(matrixValue(combo, key), viaJson ? "strict" : false));
    return out.every(Boolean) ? out : null;
  }
  let parsed = value;
  if (typeof value === "string") {
    if (!json) {
      return null;
    }
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  let labels;
  let group = "";
  if (Array.isArray(parsed)) {
    labels = parsed;
  } else if (parsed && typeof parsed === "object") {
    group = parsed.group === undefined || parsed.group === null ? "" : String(parsed.group).trim();
    labels = typeof parsed.labels === "string" ? [parsed.labels] : Array.isArray(parsed.labels) ? parsed.labels : [];
  } else {
    return null;
  }
  labels = labels.map((label) => String(label).trim());
  const unreadable = (text) => text.includes("${{") && !whole.test(text);
  if (labels.some(unreadable) || unreadable(group)) {
    return null;
  }
  let lost = false;
  const fill = (text, combo) => {
    const m = whole.exec(text);
    if (!m) {
      return [text];
    }
    const got = matrixValue(combo, m[1]);
    if (got === undefined) {
      lost = true; // '' in GitHub, with no certain effect on the runner
      return [];
    }
    if (Array.isArray(got)) {
      return got.map(String);
    }
    // An object, or fromJSON() of a JSON string, gives its labels.
    const viaJson = /fromjson\(/i.test(text);
    if ((got && typeof got === "object") || viaJson) {
      const req = request(got, viaJson ? "strict" : false);
      if (!req) {
        lost = true;
        return [];
      }
      return req.labels;
    }
    return got === undefined || got === null ? [] : [String(got)];
  };
  const out = combos.map((combo) => ({
    labels: labels.flatMap((label) => fill(label, combo)).filter((label) => label.trim() !== ""),
    group: fill(group, combo)[0]?.trim() ?? "",
  }));
  return lost ? null : out;
}

/**
 * The literal values of every matrix key a runner value names
 * (matrix.<key>), from the base list and include rows, even when other
 * keys are expressions. Used only to look for the label.
 */
function matrixKeyValues(value, strategy) {
  const matrix = strategy && typeof strategy === "object" ? strategy.matrix : null;
  const raw = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  if (!matrix || typeof matrix !== "object") {
    return [];
  }
  const out = [];
  for (const m of raw.matchAll(/matrix\.([A-Za-z0-9_-]+)(\.[A-Za-z0-9_.-]*)?/gi)) {
    if (m[2]) {
      continue; // matrix.<key>.<field>: not followed
    }
    out.push(matrixValue(matrix, m[1]));
    for (const row of Array.isArray(matrix.include) ? matrix.include : []) {
      if (row && typeof row === "object") {
        out.push(matrixValue(row, m[1]));
      }
    }
  }
  return out.filter((item) => item !== undefined);
}

/**
 * Jobs that could reach the singleton-release runner (.github#183), each with
 * where and why: they name its label (in runs-on, a SHARED_RUNNER_INPUTS input, a
 * reusable-workflow input named like a runner input, or the matrix key a
 * runner reads), or they ask for a runner with no pool label at all
 * ([self-hosted, linux, arm64], [linux], also from the matrix
 * keys a runner reads, a JSON SHARED_RUNNER_INPUTS input, or a reusable-workflow
 * input named like runs_on, runner or labels), which GitHub may give any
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
    // SHARED_RUNNER_INPUTS mean a runner only for singleton-sd/.github's
    // shared workflows; for any other called workflow they are its own inputs.
    const shared = typeof job.uses === "string" && /^singleton-sd\/\.github\/\.github\/workflows\//i.test(job.uses);
    const present = ([, value]) => value !== undefined && value !== null && value !== "";
    const withRunsOn = SHARED_RUNNER_INPUTS.map((key) => [`with.${key}`, withs[key]]).filter(present);
    const fields = [["runs-on", job["runs-on"]], ...(shared ? withRunsOn : [])].filter(present);
    // A plain runs-on string is one label; the shared inputs are JSON that
    // the shared workflow passes to fromJSON(), so anything else fails there.
    const isJson = (name) => (name === "runs-on" ? false : "strict");
    // Inputs of a reusable-workflow call: the label is looked for in any
    // input whose name has "run" or "label" as a whole word (so an
    // App slug elsewhere does not count); the no-pool test reads only inputs
    // named like a runner request (runs_on, runner, runner_labels...).
    const norm = (key) => key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase();
    const RUNNER_INPUTS = new Set([...SHARED_RUNNER_INPUTS, "runner", "runners", "runner_label", "runner_labels", "runs_on_labels"]);
    const inputs = typeof job.uses === "string" ? Object.entries(withs).filter(([key]) => !SHARED_RUNNER_INPUTS.includes(key)) : [];
    const RUN_TOKENS = new Set(["run", "runs", "runner", "runners", "label", "labels"]);
    const runToken = (key) =>
      !NOT_RUNNER_INPUTS.has(norm(key)) &&
      norm(key).split("_").some((part) => RUN_TOKENS.has(part));
    const labelFields = [...fields, ...(shared ? [] : withRunsOn), ...inputs.filter(([key]) => runToken(key)).map(([key, value]) => [`with.${key}`, value])];
    const runnerInputs = [
      ...(shared ? [] : withRunsOn),
      ...inputs.filter(([key]) => RUNNER_INPUTS.has(norm(key))).map(([key, value]) => [`with.${key}`, value]),
    ];
    const named = labelFields.filter(([, value]) => namesRelease(text(value))).map(([name]) => name);
    // Looking for the label, a value is read leniently (JSON if it parses).
    // The matrix is read only through the runner fields and inputs named
    // for a runner (runner, ci_runner, build_runs_on), not labels or others.
    const runnerNamed = inputs.filter(([key]) => {
      const parts = norm(key).split("_");
      return (
        !NOT_RUNNER_INPUTS.has(norm(key)) &&
        (parts.includes("runner") || parts.includes("runners") || /(^|_)runs_on$/.test(norm(key)))
      );
    }).map(([key, value]) => [`with.${key}`, value]);
    const matrixFields = [...fields, ...(shared ? [] : withRunsOn), ...runnerNamed];
    const fromMatrix = matrixFields.flatMap(([name, value]) => matrixRequests(value, job.strategy, name !== "runs-on") ?? []);
    // A label written literally in a matrix key the runner names counts,
    // whatever the rest of the matrix (expressions, missing keys, exclude).
    if (
      fromMatrix.some((req) => namesRelease(text(req.labels)) || namesRelease(req.group)) ||
      matrixFields.some(([, value]) => namesRelease(text(matrixKeyValues(value, job.strategy))))
    ) {
      named.push("strategy");
    }
    if (named.length) {
      found.push({ id, where: named.join(", "), why: "label" });
      continue;
    }
    // An input of a called workflow (runner: linux may pick an OS) counts as
    // no pool only when it asks for self-hosted itself.
    const selfHosted = (req) => Boolean(req) && req.labels.some((label) => label.trim().toLowerCase() === "self-hosted");
    // The no-pool test reads only runs-on and the shared workflows'
    // SHARED_RUNNER_INPUTS: what a called workflow does with another input
    // is unknown, so a generic one is a warning below, never an error.
    // The no-pool error reads only literal values. A request built from the
    // matrix is a warning (below): the expansion is a model of GitHub's, and
    // a wrong guess there must never fail a scan.
    const open = fields.filter(([name, value]) => noPool(request(value, isJson(name)))).map(([name]) => name);
    if (open.length) {
      found.push({ id, where: open.join(", "), why: "no-pool" });
      continue;
    }
    // Anything else this check cannot resolve exactly is a warning, never a
    // release error: a runner field or runner input set by an expression
    // that the matrix expansion did not resolve. `covered` marks the ones
    // scanJobs already warns about for files under the scan root.
    const resolved = (value, name) => (matrixRequests(value, job.strategy, isJson(name)) ?? []).length > 0;
    const genericInput = (value) => {
      const direct = request(value);
      const reqs = direct ? [direct] : (matrixRequests(value, job.strategy) ?? []);
      return reqs.some((req) => noPool(req) && selfHosted(req));
    };
    const matrixOpen = fields.some(([name, value]) => (matrixRequests(value, job.strategy, isJson(name)) ?? []).some(noPool));
    // A shared runs_on that fromJSON() cannot read fails at run time.
    const badJson = fields.filter(([name, value]) => name !== "runs-on" && !text(value).includes("${{") && request(value, "strict") === null);
    const unread = [
      ...(matrixOpen ? [["strategy", null]] : []),
      ...badJson,
      ...fields.filter(([name, value]) => text(value).includes("${{") && !resolved(value, name)),
      ...runnerInputs.filter(([name, value]) => (text(value).includes("${{") && !resolved(value, name)) || genericInput(value)),
    ];
    if (unread.length) {
      // scanJobs warns for a runs-on whose labels are an expression, and a
      // SHARED_RUNNER_INPUTS string with one, unless the job is public-only.
      const scanned = ([name, value]) =>
        !publicOnly(job.if) &&
        ((name === "runs-on" && runnerLabels(value) === null) ||
          (SHARED_RUNNER_INPUTS.some((key) => name === `with.${key}`) && withRunsOnLabels(value) === null));
      const covered = unread.every(scanned);
      found.push({ id, where: unread.map(([name]) => name).join(", "), why: "unreadable", covered });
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
  const inScanRoot = new Set(listCallerWorkflowFiles(root).map((file) => resolve(file)));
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
    let raw = "";
    try {
      raw = readFileSync(file, "utf8");
      loaded = loadYaml(raw);
    } catch {
      // Not resolvable: a warning here (a file under the scan root also gets
      // the YAML parse error below), unless its text names the label.
      // In raw YAML the label may sit next to brackets or quotes ([..., x]),
      // but not be part of a longer name (singleton-release[bot]).
      if (/(^|[^A-Za-z0-9_.-])singleton-release(?![A-Za-z0-9_.\-[])/i.test(raw)) {
        result.errors.push(`${rel}: cannot be parsed, and its text names the singleton-release runner (.github#183, singleton-sd/engineering#506)`);
        result.release += 1;
        continue;
      }
      result.warnings.push(`${rel}: cannot be read, so the singleton-release runner check (.github#183) could not check it`);
      continue;
    }
    for (const { id, where, why, covered } of releaseJobs(loaded)) {
      if (why === "unreadable") {
        if (covered && inScanRoot.has(resolve(file))) {
          continue; // scanJobs warns about it below
        }
        result.warnings.push(
          `${rel}: job ${id} sets its runner (${where}) with an expression or an input the called workflow decides, which the singleton-release runner check (.github#183) cannot resolve`,
        );
        continue;
      }
      const runs = relative(releaseRoot, file).split(sep).join("/").startsWith(".github/workflows/");
      if (why === "no-pool" && !runs) {
        // GitHub runs only the repository root's .github/workflows: a
        // template or a nested folder's copy is a warning.
        result.warnings.push(`${rel}: job ${id} asks for a runner with no pool label (${where}); GitHub does not run this file, but one run from it would fail the singleton-release runner check (.github#183)`);
        continue;
      }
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
      result.errors.push(`${rel}: YAML parse error${error.line ? ` (line ${error.line})` : ""}`);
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
    console.error(`runner-policy: ${printable(error.message)}`);
    return 2;
  }
  if (result.skipped) {
    console.log(`runner-policy: skipped, ${result.skipped}`);
  }
  for (const line of result.allowed) {
    console.log(`OK ${printable(line)}`);
  }
  for (const line of result.warnings) {
    console.log(`::warning::${escapeData(line)}`);
  }
  for (const line of result.errors) {
    console.log(`::error::${escapeData(line)}`);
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

if (runDirectly(import.meta.url)) {
  // .github#311: anything main does not catch (writing --json-out, a bad
  // result) is one encoded ::error:: line, not Node's raw report.
  let code;
  try {
    code = main();
  } catch (error) {
    process.stderr.write(`::error::${escapeData(`runner-policy: ${errorText(error)}`)}\n`);
    code = 2;
  }
  endWith(code);
}
