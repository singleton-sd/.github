#!/usr/bin/env node
/**
 * Plan for pages-deploy-app.yml (#32, ADR-026 D3/D4 and the 18 Dec 2026
 * amendment). Inputs come from env, never argv:
 *   PROJECTS            one "<pages-project>=<artifact-name>" per line
 *   PRODUCTION_BRANCH   Cloudflare production branch (default main)
 *   DRY_RUN             "true" or "false"
 *   GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_REPOSITORY, PR_NUMBER, HEAD_REPO
 *
 * Production only from a push (or a dispatch) on the production branch. A
 * same-repo pull request deploys a preview on branch "pr-<number>", never
 * production. A fork pull request is skipped: no OIDC token, no Cloudflare
 * token. Anything else is refused unless dry_run.
 * Writes matrix, branch and mode to GITHUB_OUTPUT.
 */
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorText, escapeData } from './workflow-command.mjs';

const PROJECT_RE = /^[a-z0-9][a-z0-9-]{0,57}$/;
const ARTIFACT_RE = /^[A-Za-z0-9._-]{1,100}$/;
const BRANCH_RE = /^[A-Za-z0-9._-]{1,100}$/;
export const MAX_PROJECTS = 10;

export function parseProjects(raw) {
  const lines = String(raw ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) throw new Error('projects is empty: one "<pages-project>=<artifact-name>" per line.');
  if (lines.length > MAX_PROJECTS) throw new Error(`projects lists ${lines.length} entries; at most ${MAX_PROJECTS}.`);
  const out = lines.map((line) => {
    const eq = line.indexOf('=');
    const project = eq < 0 ? '' : line.slice(0, eq).trim();
    const artifact = eq < 0 ? '' : line.slice(eq + 1).trim();
    if (!PROJECT_RE.test(project)) {
      throw new Error(`Invalid Pages project in ${JSON.stringify(line)}: use [a-z0-9-], at most 58 characters.`);
    }
    if (!ARTIFACT_RE.test(artifact)) {
      throw new Error(`Invalid artifact name in ${JSON.stringify(line)}: use [A-Za-z0-9._-].`);
    }
    return { project, artifact };
  });
  if (new Set(out.map((p) => p.project)).size !== out.length) throw new Error('projects lists a Pages project twice.');
  return out;
}

export function planDeploy(env) {
  const dryRun = env.DRY_RUN ?? 'false';
  if (dryRun !== 'true' && dryRun !== 'false') throw new Error('dry_run must be true or false.');
  const projects = parseProjects(env.PROJECTS);
  const production = env.PRODUCTION_BRANCH || 'main';
  if (!BRANCH_RE.test(production)) throw new Error(`Invalid production_branch '${production}'.`);
  const event = env.GITHUB_EVENT_NAME ?? '';
  const ref = env.GITHUB_REF ?? '';

  if (event === 'pull_request') {
    if (!/^\d{1,10}$/.test(env.PR_NUMBER ?? '')) throw new Error('PR_NUMBER is missing on a pull_request run.');
    if (!env.HEAD_REPO || env.HEAD_REPO !== env.GITHUB_REPOSITORY) {
      return { mode: 'skip', branch: '', projects, reason: 'fork pull request: no preview, no token' };
    }
    // Cloudflare treats a deploy to the production branch name as
    // production, so a preview branch must never be that name.
    const branch = `pr-${env.PR_NUMBER}`;
    if (branch === production) throw new Error(`Preview branch ${branch} would be the production branch.`);
    return { mode: 'preview', branch, projects };
  }
  if ((event === 'push' || event === 'workflow_dispatch') && ref === `refs/heads/${production}`) {
    return { mode: 'production', branch: production, projects };
  }
  if (dryRun === 'true') {
    return { mode: 'preview', branch: 'dry-run', projects };
  }
  throw new Error(
    `pages-deploy-app deploys production only from ${event === 'push' ? 'a push' : 'a push or dispatch'} to ` +
      `refs/heads/${production}, and previews only on pull_request (event ${event || '(empty)'}, ref ${ref || '(empty)'}).`,
  );
}

function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    const plan = planDeploy(process.env);
    console.log(
      `Mode ${plan.mode}${plan.branch ? ` on branch ${plan.branch}` : ''}: ` +
        `${plan.projects.map((p) => `${p.project} <- ${p.artifact}`).join(', ')}${plan.reason ? ` (${plan.reason})` : ''}`,
    );
    setOutput('mode', plan.mode);
    setOutput('branch', plan.branch);
    setOutput('matrix', JSON.stringify(plan.projects));
  } catch (error) {
    console.error(`::error::${escapeData(errorText(error))}`);
    process.exit(1);
  }
}
