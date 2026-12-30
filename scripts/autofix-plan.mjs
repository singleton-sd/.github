#!/usr/bin/env node
/**
 * Gate for autofix.yml (#49). Inputs come from env, never argv.
 *
 *   node autofix-plan.mjs gate   EVENT, REPO, PR_HEAD_REPO, PR_HEAD_SHA,
 *                                PR_HEAD_REF, PR_NUMBER, DEFAULT_BRANCH, GITHUB_SHA,
 *                                GITHUB_REF_NAME, DRY_RUN, WORKING_DIRECTORY,
 *                                CI_WORKFLOW
 *   node autofix-plan.mjs loop   HEAD_AUTHOR_EMAIL, HEAD_SUBJECT,
 *                                CI_WORKFLOW_PATH (optional)
 *   node autofix-plan.mjs dispatch  CI_WORKFLOW_PATH
 *
 * gate: a same-repo pull_request runs on the PR head. A fork PR is skipped
 * (no write token ever reaches fork code), and so is one whose head is the
 * default branch, unless dry_run. Any other event is skipped,
 * unless dry_run, which runs on the pushed commit so self-test can
 * exercise it on main.
 * loop: skip when the head commit is already an autofix commit by
 * github-actions[bot], so there is at most one autofix commit per head.
 * It then runs the dispatch check when CI_WORKFLOW_PATH is set.
 * dispatch: skip when the PR head's ci_workflow file is missing or has no
 * workflow_dispatch trigger (#54). The push would land, but starting CI on
 * it would fail with 422 and leave the new head without checks. It also
 * reports pr_input: whether the file declares a pr_number workflow_dispatch
 * input (#55). Only then does the push job send inputs[pr_number], so the
 * dispatched run verifies the PR merge result; a caller without the input
 * would answer 422 to an unexpected input.
 * Writes run, reason, head_sha, head_ref, pr_number (gate) and pr_input
 * (loop, dispatch) to GITHUB_OUTPUT.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorText, escapeData } from './workflow-command.mjs';

export const AUTOFIX_SUBJECT = 'style: autofix lint and format';
export const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';
const SHA_RE = /^[0-9a-f]{40}$/;
// git check-ref-format --branch is the final word in the push job; this
// keeps obviously bad names out of outputs and logs.
const REF_RE = /^(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._\/-]{1,200}$/;
const WD_RE = /^[A-Za-z0-9._@+\/-]{1,200}$/;
const WORKFLOW_RE = /^[A-Za-z0-9._-]{1,100}\.ya?ml$/;
const PR_NUMBER_RE = /^[1-9][0-9]{0,9}$/;

function checkCommon(env) {
  const dryRun = env.DRY_RUN ?? 'false';
  if (dryRun !== 'true' && dryRun !== 'false') throw new Error('dry_run must be true or false.');
  const wd = env.WORKING_DIRECTORY || '.';
  const segments = wd.split('/');
  const bad = wd !== '.' && segments.some((seg) => seg === '' || seg === '.' || seg === '..');
  if (!WD_RE.test(wd) || bad) {
    throw new Error(`Invalid working_directory '${wd}': '.' or a plain relative path such as apps/api (no './', '..', '//' or trailing '/').`);
  }
  const ci = env.CI_WORKFLOW ?? '';
  if (ci !== '' && !WORKFLOW_RE.test(ci)) {
    throw new Error(`Invalid ci_workflow '${ci}': a workflow file name such as ci.yml, or empty.`);
  }
  return { dryRun: dryRun === 'true' };
}

export function gate(env) {
  const { dryRun } = checkCommon(env);
  const event = env.EVENT ?? '';
  if (event === 'pull_request') {
    if (!env.PR_HEAD_REPO || env.PR_HEAD_REPO !== env.REPO) {
      return { run: false, reason: 'fork pull request: autofix skipped, no token', head_sha: '', head_ref: '', pr_number: '' };
    }
    const sha = env.PR_HEAD_SHA ?? '';
    const ref = env.PR_HEAD_REF ?? '';
    if (!SHA_RE.test(sha)) throw new Error('pull_request head SHA is missing or malformed.');
    if (!REF_RE.test(ref)) throw new Error(`Unsupported head branch name ${JSON.stringify(ref)}.`);
    if (!env.DEFAULT_BRANCH) throw new Error('DEFAULT_BRANCH is missing.');
    // A push by the App starts what releases or deploys from it (.github#154).
    // A dry run pushes nothing. The push job's own check ignores case too.
    if (!dryRun && ref === env.DEFAULT_BRANCH) {
      return { run: false, reason: `the head is the default branch ${ref}: autofix never pushes there`, head_sha: '', head_ref: '', pr_number: '' };
    }
    const prNumber = env.PR_NUMBER ?? '';
    if (!PR_NUMBER_RE.test(prNumber)) throw new Error('pull_request number is missing or malformed.');
    return { run: true, reason: 'same-repo pull request', head_sha: sha, head_ref: ref, pr_number: prNumber };
  }
  if (dryRun) {
    const sha = env.GITHUB_SHA ?? '';
    if (!SHA_RE.test(sha)) throw new Error('GITHUB_SHA is missing or malformed.');
    const ref = REF_RE.test(env.GITHUB_REF_NAME ?? '') ? env.GITHUB_REF_NAME : 'dry-run';
    return { run: true, reason: `dry_run on ${event || 'unknown event'}`, head_sha: sha, head_ref: ref, pr_number: '' };
  }
  // Not an error: callers often keep autofix in the ci.yml that autofix
  // itself dispatches, or that also runs on push. Nothing is written here.
  return { run: false, reason: `event ${event || '(empty)'}: autofix runs on pull_request only`, head_sha: '', head_ref: '', pr_number: '' };
}

/** Drop a YAML comment: '#' at line start or after whitespace, outside quotes. */
function stripComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

const unquote = (v) => v.trim().replace(/^(["'])(.*)\1$/, '$2');

/**
 * Block-map children of the key on line `start`: [{ key, line }] at the first
 * deeper indent, until the indent drops back to the key's own or less.
 */
function blockChildren(lines, start) {
  const own = lines[start].length - lines[start].trimStart().length;
  const out = [];
  let indent = -1;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const lead = line.length - line.trimStart().length;
    if (lead <= own) break;
    if (indent < 0) indent = lead;
    if (lead !== indent) continue;
    out.push({ key: unquote(line.trim().replace(/^-\s*/, '').split(':')[0]), line: i });
  }
  return out;
}

/**
 * True when the workflow's top-level `on:` names workflow_dispatch, in any of
 * GitHub's forms: a scalar, a flow list, a flow map, a block list or a block
 * map. Mentions in comments, descriptions or other keys do not count.
 */
export function hasWorkflowDispatch(text) {
  const lines = String(text).split(/\r?\n/).map(stripComment);
  const start = lines.findIndex((l) => /^(on|"on"|'on')\s*:/.test(l));
  if (start < 0) return false;
  const inline = lines[start].replace(/^(on|"on"|'on')\s*:/, '').trim();
  if (inline) {
    const body = inline.replace(/^[[{]|[\]}]$/g, '');
    return body
      .split(',')
      .map((part) => unquote(part.split(':')[0]))
      .includes('workflow_dispatch');
  }
  let indent = -1;
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) continue;
    const lead = line.length - line.trimStart().length;
    if (lead === 0) break; // next top-level key
    if (indent < 0) indent = lead;
    if (lead !== indent) continue; // deeper: a trigger's own settings
    const item = line.trim().replace(/^-\s*/, '');
    if (unquote(item.split(':')[0]) === 'workflow_dispatch') return true;
  }
  return false;
}

/**
 * True when `on: workflow_dispatch: inputs:` declares `name`, in block form
 * (the form callers use). Any other form reads as false: the push job then
 * dispatches without the input, as before #55, which cannot fail.
 */
export function hasDispatchInput(text, name) {
  const lines = String(text).split(/\r?\n/).map(stripComment);
  const on = lines.findIndex((l) => /^(on|"on"|'on')\s*:\s*$/.test(l));
  if (on < 0) return false;
  const wd = blockChildren(lines, on).find((c) => c.key === 'workflow_dispatch');
  if (!wd || !/:\s*$/.test(lines[wd.line])) return false;
  const inputs = blockChildren(lines, wd.line).find((c) => c.key === 'inputs');
  if (!inputs || !/:\s*$/.test(lines[inputs.line])) return false;
  return blockChildren(lines, inputs.line).some((c) => c.key === name);
}

export function dispatch(env) {
  const file = env.CI_WORKFLOW_PATH ?? '';
  if (!file) return { run: true, reason: 'no ci_workflow: no dispatch check', pr_input: false };
  // The reason quotes the file name and goes to GITHUB_OUTPUT (.github#264).
  if (/[\r\n]/.test(file)) throw new Error(`ci_workflow path ${JSON.stringify(file)} holds a CR or LF.`);
  if (!existsSync(file)) {
    return { run: false, reason: `${path.basename(file)} is not on this branch: merge the base branch into the PR`, pr_input: false };
  }
  if (!hasWorkflowDispatch(readFileSync(file, 'utf8'))) {
    return {
      run: false,
      pr_input: false,
      reason: `${path.basename(file)} on this branch has no workflow_dispatch trigger: merge the base branch into the PR, or add workflow_dispatch to it (a caller that passes the App key sets ci_workflow to "" instead)`,
    };
  }
  const prInput = hasDispatchInput(readFileSync(file, 'utf8'), 'pr_number');
  return {
    run: true,
    reason: prInput
      ? `${path.basename(file)} has workflow_dispatch with a pr_number input`
      : `${path.basename(file)} has workflow_dispatch (no pr_number input: the dispatched run verifies the branch, not the merge result; #55)`,
    pr_input: prInput,
  };
}

export function loop(env) {
  const isBot = (env.HEAD_AUTHOR_EMAIL ?? '') === BOT_EMAIL;
  const isAutofix = (env.HEAD_SUBJECT ?? '') === AUTOFIX_SUBJECT;
  if (isBot && isAutofix) return { run: false, reason: 'head is already an autofix commit', pr_input: false };
  const d = dispatch(env);
  if (!d.run) return d;
  return { run: true, reason: `head is not an autofix commit; ${d.reason}`, pr_input: d.pr_input };
}

function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    const mode = process.argv[2];
    const modes = { gate, loop, dispatch };
    const result = modes[mode] ? modes[mode](process.env) : null;
    if (!result) throw new Error('usage: autofix-plan.mjs gate|loop|dispatch');
    if (!result.run && mode !== 'gate') console.log(`::notice::autofix skipped: ${escapeData(result.reason)}`);
    console.log(`${result.run ? 'run' : 'skip'}: ${result.reason}`);
    for (const [k, v] of Object.entries(result)) setOutput(k, String(v));
  } catch (error) {
    console.error(`::error::${escapeData(errorText(error))}`);
    process.exit(1);
  }
}
