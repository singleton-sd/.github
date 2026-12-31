#!/usr/bin/env node
/**
 * Every job of this repository turns Node's compile cache off (.github#453).
 *
 * npm 11, pnpm 11 and corepack load compiled code from
 * <tmp>/node-compile-cache. Node checks only a checksum, so an earlier job on
 * a reused runner can leave code there that the next job runs with its token.
 * So every workflow sets NODE_DISABLE_COMPILE_CACHE: "1" in its top-level
 * env, for all its jobs, and every step of a composite action sets it too,
 * since those also run in a caller's own job. Nothing may set it to another
 * value, in any env, or name another cache folder. Not covered: a script that
 * unsets it, a command started with an empty environment (env -i), and
 * Yarn 1, which has a cache of its own (#481). All workflows and steps, not
 * only those with a token or a visible npm: an exact list would miss one.
 *
 * Usage: node scripts/check-compile-cache.mjs [ROOT]
 */
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { actionFiles, loadYaml, workflowFiles } from "./lint-contract.mjs";
import { endWith } from "./end-with.mjs";
import { runDirectly } from "./run-directly.mjs";
import { errorText, escapeData, printable } from "./workflow-command.mjs";

const OFF = "NODE_DISABLE_COMPILE_CACHE";
const NAMES = /\bNODE_(?:DISABLE_)?COMPILE_CACHE\b/i;
const isMap = (node) => Boolean(node) && typeof node === "object" && !Array.isArray(node);
const isOff = (env) => isMap(env) && String(env[OFF]) === "1";

/** What is wrong in one parsed workflow or action.yml. */
export function compileCacheErrors(loaded) {
  if (!isMap(loaded)) return ["not a mapping"];
  const errors = [];
  if (loaded.runs === undefined) {
    if (!isOff(loaded.env)) errors.push(`the workflow's top-level env must set ${OFF}: "1"`);
  } else if (String(loaded.runs?.using).toLowerCase() !== "composite" || !Array.isArray(loaded.runs.steps)) {
    errors.push("not a composite action with a list of steps, so this check cannot read it");
  } else {
    for (const [i, step] of loaded.runs.steps.entries()) {
      if (!isOff(step?.env)) errors.push(`step ${JSON.stringify(step?.name ?? i + 1)} must set ${OFF}: "1" in its env`);
    }
  }
  const visit = (node) => {
    if (Array.isArray(node)) node.forEach(visit);
    if (!isMap(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if ((NAMES.test(key) && !(key === OFF && String(value) === "1")) || (typeof value === "string" && NAMES.test(value))) {
        errors.push(`${JSON.stringify(key)} names Node's compile cache; only ${OFF}: "1" is allowed`);
      }
      visit(value);
    }
  };
  visit(loaded);
  return errors;
}

export function main([root = join(dirname(fileURLToPath(import.meta.url)), "..")] = []) {
  const files = [...workflowFiles(root), ...actionFiles(root)];
  if (files.length === 0) throw new Error("no workflows or composite actions to check");
  let bad = 0;
  for (const file of files) {
    const rel = relative(root, file);
    for (const error of compileCacheErrors(loadYaml(readFileSync(file, "utf8")))) {
      bad += 1;
      console.log(`FAIL ${printable(`${rel}: ${error}`)} (.github#453)`);
    }
  }
  if (bad === 0) console.log(`check-compile-cache: ${files.length} workflows and actions turn Node's compile cache off`);
  return bad === 0 ? 0 : 1;
}

if (runDirectly(import.meta.url)) {
  let code = 2;
  try {
    code = main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${escapeData(`check-compile-cache: ${errorText(error)}`)}`);
  }
  endWith(code);
}
