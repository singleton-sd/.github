#!/usr/bin/env node
/**
 * Node must be set up before a step runs it (.github#133). On the
 * self-hosted singleton-home-1 runners Node is only in the tool cache, so it
 * is not on PATH until actions/setup-node (directly, or through
 * actions/setup-pnpm-node) has run in the same job. A `run:` step that calls
 * node, npm, npx, pnpm or corepack before that fails with exit 127.
 *
 * A step that uses one of this repo's composite actions (./actions/NAME, or
 * the ./.github-workflows-src checkout of it) counts as running Node when
 * the composite runs Node before setting it up itself (app-config-read).
 *
 * Composites nested inside a local composite are followed too, and a local
 * composite that sets Node up itself counts as a setup.
 *
 * A setup step with an if: makes Node ready only for later steps with the
 * same if: (as in autofix's fix job); any other later step still needs an
 * unconditional setup. In a composite any setup counts, whatever its if:.
 * The generated "Lock nested pin" steps (if: github.run_attempt == 0) never
 * run, and a setup with continue-on-error: true may not have run, so
 * neither counts.
 *
 * Checks every job of the shared (workflow_call) workflows. The self-*
 * workflows run on GitHub-hosted runners in this public repo and are
 * skipped.
 *
 * What it cannot see (.github#137): node or npm run inside a script that a
 * step calls (bash scripts/x.sh), remote action refs
 * (singleton-sd/.github/actions/X@v1) and third-party actions, if:
 * conditions that differ in text but mean the same, a same-text if: whose
 * value changes between the setup and the later step (env or step outputs
 * written in between), a composite whose conditional setups do not cover
 * every case, and Node that a runner image or job container already puts
 * on PATH.
 *
 * Usage: node scripts/check-node-setup.mjs [--root DIR] [FILE...]
 * Exit 0 pass, 1 a step runs Node before setup, 2 usage or parse problem.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

import { loadYaml } from "./check-caller-contract.mjs";

// A command word, not part of a path or name (node_modules, .node, --node).
const NODE_COMMAND = /(?:^|[\s;&|(`"'])(node|npm|npx|pnpm|corepack)(?=[\s"']|$)/;
const SETUP_USES = /^(?:actions\/setup-node@|(?:\.\/(?:[^@]*\/)?|singleton-sd\/\.github\/)actions\/setup-pnpm-node\/?(?:@|$))/;
const NEVER_RUNS = /github\.run_attempt\s*==\s*0/;

/** A shell line without its comment: a # that starts a word outside quotes. */
export function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote) {
      if (c === "\\" && quote === '"') i += 1;
      else if (c === quote) quote = null;
    } else if (c === "\\") i += 1;
    else if (c === "'" || c === '"') quote = c;
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  // A quote left open (an apostrophe in prose, a string spanning lines):
  // fall back to dropping from the first word-starting #.
  return quote ? line.replace(/(^|\s)#.*$/, "$1") : line;
}

/**
 * A line without its echo and printf commands, so prose such as
 * echo "pnpm comes from package.json" is not read as a command. Splits on
 * ;, & and | outside quotes; an echo with $( or a backtick is kept.
 */
export function dropEcho(line) {
  const parts = [];
  let quote = null;
  let start = 0;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote) {
      if (c === "\\" && quote === '"') i += 1;
      else if (c === quote) quote = null;
    } else if (c === "\\") i += 1;
    else if (c === "'" || c === '"') quote = c;
    else if (c === ";" || c === "&" || c === "|") {
      parts.push(line.slice(start, i));
      start = i + 1;
    }
  }
  // A quote left open (an apostrophe in prose): keep the line as it is.
  if (quote) return line;
  parts.push(line.slice(start));
  return parts
    .filter((part) => !/^\s*(?:echo|printf)(?:\s|$)/.test(part) || /\$\(|`/.test(part))
    .join(" ; ");
}

/**
 * The Node command a run script calls, or null. Comments and echo/printf
 * text are ignored.
 */
export function nodeCommand(script) {
  for (const raw of String(script).split("\n")) {
    const line = dropEcho(stripComment(raw));
    const m = NODE_COMMAND.exec(line);
    if (m) return m[1];
  }
  return null;
}

/**
 * True when the step sets Node up: setup-node or setup-pnpm-node, or (with
 * root) one of this repo's local composites that does so itself.
 */
export function isNodeSetup(step, root = null) {
  if (!step || typeof step.uses !== "string") return false;
  if (step["continue-on-error"] === true) return false;
  if (NEVER_RUNS.test(String(step.if ?? ""))) return false;
  if (SETUP_USES.test(step.uses.trim())) return true;
  // A composite counts only when nothing in it runs Node before its setup.
  if (!root || !compositeSetsUpNode(step.uses, root, new Set())) return false;
  return compositeNodeCommand(step.uses, root) === null;
}

function loadComposite(uses, root) {
  const m = LOCAL_ACTION.exec(String(uses ?? "").trim());
  if (!m) return null;
  const path = join(root, "actions", m[1], "action.yml");
  if (!existsSync(path)) return null;
  const action = loadYaml(readFileSync(path, "utf8"));
  return { name: m[1], steps: Array.isArray(action?.runs?.steps) ? action.runs.steps : [] };
}

function compositeSetsUpNode(uses, root, seen) {
  const composite = loadComposite(uses, root);
  if (!composite || seen.has(composite.name)) return false;
  seen.add(composite.name);
  return composite.steps.some(
    (step) =>
      typeof step?.uses === "string" &&
      step["continue-on-error"] !== true &&
      !NEVER_RUNS.test(String(step.if ?? "")) &&
      (SETUP_USES.test(step.uses.trim()) || compositeSetsUpNode(step.uses, root, new Set(seen))),
  );
}

const LOCAL_ACTION = /^\.\/(?:\.github-workflows-src\/)?actions\/([A-Za-z0-9_-]+)\/?$/;

/** The if: of a step as text ("" when none, or always true). */
function condition(step) {
  const raw = String(step?.if ?? "").trim();
  const bare = raw.replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, "$1").trim();
  return bare === "" || bare === "success()" ? "" : bare;
}

/**
 * The Node command a local composite action runs before it sets Node up
 * itself, or null. Follows nested local composites. root is this
 * repository's checkout.
 */
export function compositeNodeCommand(uses, root, seen = new Set()) {
  const composite = loadComposite(uses, root);
  if (!composite || seen.has(composite.name)) return null;
  seen.add(composite.name);
  const found = stepsBeforeSetup(composite.steps, root, seen, true);
  return found.length > 0 ? `${found[0].command} (in actions/${composite.name})` : null;
}

/**
 * [{ step, command }] for steps that run Node before a setup covers them.
 * In a composite any setup counts, whatever its if: (setup-pnpm-node picks
 * one of several setup-node steps by input).
 */
function stepsBeforeSetup(steps, root, seen, composite = false) {
  const out = [];
  let ready = false;
  const covered = new Set();
  steps.forEach((step, index) => {
    if (ready) return;
    const cond = condition(step);
    if (isNodeSetup(step, root)) {
      if (cond === "" || composite) ready = true;
      else covered.add(cond);
      return;
    }
    if (cond !== "" && covered.has(cond)) return;
    let command = null;
    if (typeof step?.run === "string") command = nodeCommand(step.run);
    else if (root && typeof step?.uses === "string") command = compositeNodeCommand(step.uses, root, new Set(seen));
    if (command) out.push({ step: step.name || `#${index + 1}`, command });
  });
  return out;
}

/**
 * [{ job, step, command }] for each step that runs Node before a setup in
 * its job. root, when given, resolves this repo's composite actions.
 */
export function nodeBeforeSetup(workflow, root = null) {
  const out = [];
  const jobs = workflow && typeof workflow.jobs === "object" ? workflow.jobs : {};
  for (const [job, body] of Object.entries(jobs)) {
    if (!body || !Array.isArray(body.steps)) continue;
    for (const v of stepsBeforeSetup(body.steps, root, new Set())) out.push({ job, ...v });
  }
  return out;
}

export function isShared(path, workflow) {
  if (/(^|\/)self-[a-z-]+\.yml$/.test(path)) return false;
  const on = workflow?.on ?? workflow?.[true];
  return Boolean(on && typeof on === "object" && "workflow_call" in on);
}

export function main(argv) {
  let root = process.cwd();
  const files = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") root = argv[++i];
    else if (argv[i].startsWith("-")) {
      console.error(`unknown option ${argv[i]}`);
      return 2;
    } else files.push(argv[i]);
  }
  if (files.length === 0) {
    const dir = join(root, ".github", "workflows");
    for (const name of readdirSync(dir).sort()) {
      if (/\.ya?ml$/.test(name)) files.push(join(dir, name));
    }
  }
  let bad = 0;
  let checked = 0;
  for (const file of files) {
    const rel = relative(root, file) || file;
    let workflow;
    try {
      workflow = loadYaml(readFileSync(file, "utf8"));
    } catch (error) {
      console.error(`${rel}: ${error.message}`);
      return 2;
    }
    if (!isShared(rel, workflow)) continue;
    checked += 1;
    for (const v of nodeBeforeSetup(workflow, root)) {
      bad += 1;
      console.log(
        `FAIL ${rel} job ${v.job}: step "${v.step}" runs ${v.command} before actions/setup-node in its job (.github#133)`,
      );
    }
  }
  if (bad > 0) return 1;
  console.log(`check-node-setup: ${checked} shared workflows set up Node before running it`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main(process.argv.slice(2)));
}
