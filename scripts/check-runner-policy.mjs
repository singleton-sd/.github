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
 *
 * Usage:
 *   node scripts/check-runner-policy.mjs --root DIR --repo OWNER/NAME
 *     --private true|false|"" [--base-sha SHA] [--allowlist PATH]
 *     [--json-out PATH]
 * Exit 0 pass or warnings, 1 errors, 2 usage or parse problem.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { listCallerWorkflowFiles, loadYaml } from "./check-caller-contract.mjs";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ALLOWLIST = join(THIS_DIR, "runner-allowlist.json");
const HOSTED = /^(ubuntu|macos|windows)-/i;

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
  const result = { skipped: "", errors: [], warnings: [], allowed: [] };
  if (!isPrivate) {
    result.skipped = "not a private repository (or visibility unknown)";
    return result;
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
  const args = { root: ".", repo: "", private: "", baseSha: "", allowlist: "", jsonOut: "" };
  const keys = {
    "--root": "root",
    "--repo": "repo",
    "--private": "private",
    "--base-sha": "baseSha",
    "--allowlist": "allowlist",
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
