#!/usr/bin/env node
/**
 * Every pnpm/action-setup in this repository has a TMPDIR of its own
 * (.github#474).
 *
 * pnpm/action-setup runs `pnpm self-update`, which starts the new pnpm in a
 * folder below os.tmpdir(). pnpm searches upward from there, so a leftover
 * /tmp/.pnpmfile.cjs on a reused runner is code. Each step therefore points
 * TMPDIR at an empty folder in RUNNER_TEMP that holds stop files. Only the
 * two exact folders below are allowed: the shared one, and the one
 * pages-visual-deps.yml already uses (#446).
 *
 * Usage: node scripts/check-pnpm-tmpdir.mjs [ROOT]
 */
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { actionFiles, loadYaml, workflowFiles } from "./lint-contract.mjs";
import { endWith } from "./end-with.mjs";
import { runDirectly } from "./run-directly.mjs";
import { errorText, escapeData, printable } from "./workflow-command.mjs";

export const PNPM_SETUP_TMPDIR = "${{ runner.temp }}/pnpm-setup-tmp";
export const VISUAL_DEPS_TMPDIR = "${{ runner.temp }}/visual-deps-tmp";
export const PNPM_TMPDIR_OK = new Set([PNPM_SETUP_TMPDIR, VISUAL_DEPS_TMPDIR]);

const isMap = (node) => Boolean(node) && typeof node === "object" && !Array.isArray(node);
const isPnpmSetup = (uses) => typeof uses === "string" && /^pnpm\/action-setup@/i.test(uses);

function checkStep(step, index, errors) {
  if (!isMap(step) || !isPnpmSetup(step.uses)) return;
  const tmp = isMap(step.env) ? step.env.TMPDIR : undefined;
  if (PNPM_TMPDIR_OK.has(String(tmp ?? ""))) return;
  errors.push(
    `step ${JSON.stringify(step.name ?? index + 1)} must set TMPDIR: ${PNPM_SETUP_TMPDIR}`,
  );
}

/** What is wrong in one parsed workflow or action.yml. */
export function pnpmTmpdirErrors(loaded) {
  if (!isMap(loaded)) return ["not a mapping"];
  const errors = [];
  if (loaded.runs !== undefined) {
    if (String(loaded.runs?.using).toLowerCase() !== "composite" || !Array.isArray(loaded.runs.steps)) {
      return ["not a composite action with a list of steps, so this check cannot read it"];
    }
    loaded.runs.steps.forEach((step, i) => checkStep(step, i, errors));
    return errors;
  }
  if (!isMap(loaded.jobs)) return errors;
  for (const [jobId, job] of Object.entries(loaded.jobs)) {
    if (!isMap(job) || !Array.isArray(job.steps)) continue;
    for (const [i, step] of job.steps.entries()) {
      const before = errors.length;
      checkStep(step, i, errors);
      if (errors.length > before && jobId) {
        errors[errors.length - 1] = `job ${JSON.stringify(jobId)} ${errors[errors.length - 1]}`;
      }
    }
  }
  return errors;
}

export function main([root = join(dirname(fileURLToPath(import.meta.url)), "..")] = []) {
  const files = [...workflowFiles(root), ...actionFiles(root)];
  if (files.length === 0) throw new Error("no workflows or composite actions to check");
  let bad = 0;
  for (const file of files) {
    const rel = relative(root, file);
    for (const error of pnpmTmpdirErrors(loadYaml(readFileSync(file, "utf8")))) {
      bad += 1;
      console.log(`FAIL ${printable(`${rel}: ${error}`)} (.github#474)`);
    }
  }
  if (bad === 0) {
    console.log(`check-pnpm-tmpdir: ${files.length} workflows and actions give pnpm setup its own temp folder`);
  }
  return bad === 0 ? 0 : 1;
}

if (runDirectly(import.meta.url)) {
  let code = 2;
  try {
    code = main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${escapeData(`check-pnpm-tmpdir: ${errorText(error)}`)}`);
  }
  endWith(code);
}
