#!/usr/bin/env node
/**
 * Node must be set up before a step runs it (.github#133). On the
 * self-hosted singleton-home-1 runners Node is only in the tool cache, so it
 * is not on PATH until actions/setup-node (directly, or through
 * actions/setup-pnpm-node) has run in the same job. A `run:` step that calls
 * node, npm, npx or corepack before that fails with exit 127.
 *
 * A step that uses one of this repo's composite actions (./actions/NAME, or
 * the ./.github-workflows-src checkout of it) counts as running Node when
 * the composite runs Node before setting it up itself (app-config-read).
 *
 * Checks every job of the shared (workflow_call) workflows. The self-*
 * workflows run on GitHub-hosted runners in this public repo and are
 * skipped. The generated "Lock nested pin" steps (if: github.run_attempt
 * == 0) never run, so they do not count as a setup.
 *
 * Usage: node scripts/check-node-setup.mjs [--root DIR] [FILE...]
 * Exit 0 pass, 1 a step runs Node before setup, 2 usage or parse problem.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

import { loadYaml } from "./check-caller-contract.mjs";

// A command word, not part of a path or name (node_modules, .node, --node).
const NODE_COMMAND = /(?:^|[\s;&|(`])(node|npm|npx|corepack)(?=\s|$)/;
const SETUP_USES = /^(?:actions\/setup-node@|(?:\.\/[^@]*|singleton-sd\/\.github)\/actions\/setup-pnpm-node(?:@|$))/;
const NEVER_RUNS = /github\.run_attempt\s*==\s*0/;

/** The Node command a run script calls, or null. Comments are ignored. */
export function nodeCommand(script) {
  for (const raw of String(script).split("\n")) {
    const line = raw.replace(/(^|\s)#.*$/, "");
    const m = NODE_COMMAND.exec(line);
    if (m) return m[1];
  }
  return null;
}

export function isNodeSetup(step) {
  if (!step || typeof step.uses !== "string") return false;
  if (!SETUP_USES.test(step.uses.trim())) return false;
  return !NEVER_RUNS.test(String(step.if ?? ""));
}

const LOCAL_ACTION = /^\.\/(?:\.github-workflows-src\/)?actions\/([A-Za-z0-9_-]+)\/?$/;

/**
 * The Node command a local composite action runs before it sets Node up
 * itself, or null. root is this repository's checkout.
 */
export function compositeNodeCommand(uses, root) {
  const m = LOCAL_ACTION.exec(String(uses ?? "").trim());
  if (!m) return null;
  const path = join(root, "actions", m[1], "action.yml");
  if (!existsSync(path)) return null;
  const action = loadYaml(readFileSync(path, "utf8"));
  const steps = Array.isArray(action?.runs?.steps) ? action.runs.steps : [];
  for (const step of steps) {
    if (isNodeSetup(step)) return null;
    if (typeof step?.run === "string") {
      const command = nodeCommand(step.run);
      if (command) return `${command} (in actions/${m[1]})`;
    }
  }
  return null;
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
    let ready = false;
    body.steps.forEach((step, index) => {
      if (isNodeSetup(step)) {
        ready = true;
        return;
      }
      if (ready) return;
      let command = null;
      if (typeof step?.run === "string") command = nodeCommand(step.run);
      else if (root && typeof step?.uses === "string") command = compositeNodeCommand(step.uses, root);
      if (command) out.push({ job, step: step.name || `#${index + 1}`, command });
    });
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
