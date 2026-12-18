#!/usr/bin/env node
/**
 * Gate for autofix.yml (#49). Inputs come from env, never argv.
 *
 *   node autofix-plan.mjs gate   EVENT, REPO, PR_HEAD_REPO, PR_HEAD_SHA,
 *                                PR_HEAD_REF, GITHUB_SHA, GITHUB_REF_NAME,
 *                                DRY_RUN, WORKING_DIRECTORY, CI_WORKFLOW
 *   node autofix-plan.mjs loop   HEAD_AUTHOR_EMAIL, HEAD_SUBJECT
 *
 * gate: a same-repo pull_request runs on the PR head. A fork PR is skipped
 * (no write token ever reaches fork code). Any other event is skipped,
 * unless dry_run, which runs on the pushed commit so self-test can
 * exercise it on main.
 * loop: skip when the head commit is already an autofix commit by
 * github-actions[bot], so there is at most one autofix commit per head.
 * Writes run, reason, head_sha, head_ref to GITHUB_OUTPUT.
 */
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const AUTOFIX_SUBJECT = 'style: autofix lint and format';
export const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';
const SHA_RE = /^[0-9a-f]{40}$/;
// git check-ref-format --branch is the final word in the push job; this
// keeps obviously bad names out of outputs and logs.
const REF_RE = /^(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._\/-]{1,200}$/;
const WD_RE = /^[A-Za-z0-9._@+\/-]{1,200}$/;
const WORKFLOW_RE = /^[A-Za-z0-9._-]{1,100}\.ya?ml$/;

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
      return { run: false, reason: 'fork pull request: autofix skipped, no token', head_sha: '', head_ref: '' };
    }
    const sha = env.PR_HEAD_SHA ?? '';
    const ref = env.PR_HEAD_REF ?? '';
    if (!SHA_RE.test(sha)) throw new Error('pull_request head SHA is missing or malformed.');
    if (!REF_RE.test(ref)) throw new Error(`Unsupported head branch name ${JSON.stringify(ref)}.`);
    return { run: true, reason: 'same-repo pull request', head_sha: sha, head_ref: ref };
  }
  if (dryRun) {
    const sha = env.GITHUB_SHA ?? '';
    if (!SHA_RE.test(sha)) throw new Error('GITHUB_SHA is missing or malformed.');
    const ref = REF_RE.test(env.GITHUB_REF_NAME ?? '') ? env.GITHUB_REF_NAME : 'dry-run';
    return { run: true, reason: `dry_run on ${event || 'unknown event'}`, head_sha: sha, head_ref: ref };
  }
  // Not an error: callers often keep autofix in the ci.yml that autofix
  // itself dispatches, or that also runs on push. Nothing is written here.
  return { run: false, reason: `event ${event || '(empty)'}: autofix runs on pull_request only`, head_sha: '', head_ref: '' };
}

export function loop(env) {
  const isBot = (env.HEAD_AUTHOR_EMAIL ?? '') === BOT_EMAIL;
  const isAutofix = (env.HEAD_SUBJECT ?? '') === AUTOFIX_SUBJECT;
  if (isBot && isAutofix) return { run: false, reason: 'head is already an autofix commit' };
  return { run: true, reason: 'head is not an autofix commit' };
}

function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    const mode = process.argv[2];
    const result = mode === 'gate' ? gate(process.env) : mode === 'loop' ? loop(process.env) : null;
    if (!result) throw new Error('usage: autofix-plan.mjs gate|loop');
    console.log(`${result.run ? 'run' : 'skip'}: ${result.reason}`);
    for (const [k, v] of Object.entries(result)) setOutput(k, String(v));
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
