#!/usr/bin/env node
/**
 * Plan, re-check and clean up for pages-deploy-preview.yml (.github#129).
 * Inputs come from env (and the event file), never argv, except the command:
 *
 *   node pages-deploy-preview.mjs plan      decide deploy, cleanup or skip
 *   node pages-deploy-preview.mjs recheck   just before the token is read
 *   node pages-deploy-preview.mjs cleanup   delete one project's pr-<n> deployments
 *
 * The preview is deployed from a workflow_run run on main, never from a pull
 * request run (Pato, .github#129, 22 Dec 2026). The pull request number and
 * head commit come from the triggering run and the GitHub API, never from the
 * artifact, which is untrusted data: it is checked and uploaded, never run.
 *
 * Decisions (plan):
 *   - the triggering run must be a pull_request run whose head repository is
 *     this repository (forks publish nothing) and not Dependabot's;
 *   - the pull request is the one whose head is that commit in this
 *     repository (exactly one, else skip);
 *   - open, the run succeeded and it uploaded every listed artifact: deploy
 *     on branch pr-<n>; open otherwise: skip;
 *   - closed: cleanup. The cleanup job reads the state again inside the
 *     per-pull-request queue and keeps the preview if it was reopened (#99).
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseProjects } from './pages-deploy-app-plan.mjs';

// Until Pato approves a caller credential (.github#129 decision card), only
// this repository's self-test may log in. Add a repository here only with
// that approval and its credential in place.
export const APPROVED_CALLERS = new Set(['singleton-sd/.github']);
export const SELF_TEST_REPOSITORY = 'singleton-sd/.github';
// Identities that must never deploy previews: App Configuration (the
// workflows' default client_id elsewhere) here, and the release identity
// through the caller's AZURE_RELEASE_CLIENT_ID variable (RELEASE_CLIENT_ID).
export const REFUSED_CLIENT_IDS = new Set(['4764ad98-0805-485d-8167-123cb7e90f63']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const PR_RE = /^[1-9][0-9]{0,11}$/;
const DEPENDABOT = 'dependabot[bot]';
export const SELF_TEST_STATES = new Set(['open', 'reopened', 'closed']);

function skip(reason, projects) {
  return { mode: 'skip', reason, pr: '', prs: [], branch: '', headSha: '', runId: '', projects };
}

function checkCommon(env) {
  const dryRun = env.DRY_RUN ?? 'false';
  if (dryRun !== 'true' && dryRun !== 'false') throw new Error('dry_run must be true or false.');
  const projects = parseProjects(env.PROJECTS);
  // The artifact name becomes a download path: no '.', '..' or hidden names.
  for (const { artifact } of projects) {
    if (artifact.startsWith('.')) throw new Error(`Artifact name ${artifact} must not start with '.'.`);
  }
  const clientId = (env.CLIENT_ID ?? '').trim();
  if (dryRun === 'false') {
    if (!UUID_RE.test(clientId)) throw new Error('client_id must be the preview identity client ID (a lower-case UUID).');
    // The caller's release identity, from its own AZURE_RELEASE_CLIENT_ID
    // variable (vars in a reusable workflow are the caller's).
    const release = (env.RELEASE_CLIENT_ID ?? '').trim().toLowerCase();
    if (release !== '' && clientId === release) {
      throw new Error('client_id is the release identity: previews never log in as it. Use the preview identity.');
    }
    if (REFUSED_CLIENT_IDS.has(clientId)) {
      throw new Error('client_id is the App Configuration identity: previews never log in as it. Use the preview identity.');
    }
    if (!APPROVED_CALLERS.has(env.GITHUB_REPOSITORY ?? '')) {
      throw new Error(
        `${env.GITHUB_REPOSITORY || '(no repository)'} has no approved preview credential yet: callers run with dry_run: true ` +
          'until Pato approves one (.github#129).',
      );
    }
    if (env.GITHUB_REF !== 'refs/heads/main') throw new Error(`A preview deploy runs only from refs/heads/main (ref ${env.GITHUB_REF || '(empty)'}).`);
  }
  return { dryRun: dryRun === 'true', projects };
}

/**
 * api(pathname) returns the parsed JSON of a GitHub REST GET.
 */
export async function planPreview(env, event, api) {
  const { dryRun, projects } = checkCommon(env);
  const repo = env.GITHUB_REPOSITORY ?? '';
  const state = env.SELF_TEST_STATE ?? '';

  if (state !== '') {
    // Self-test only: a synthetic pull request numbered by the run id, so
    // concurrent main runs never share a preview branch.
    if (!SELF_TEST_STATES.has(state)) throw new Error('self_test_state must be open, reopened or closed.');
    if (repo !== SELF_TEST_REPOSITORY || env.WORKFLOW_REPOSITORY !== SELF_TEST_REPOSITORY) {
      throw new Error('self_test_state is only for this repository\'s self-test.');
    }
    if (!dryRun && !(env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF === 'refs/heads/main')) {
      throw new Error('A live self-test preview runs only on a push to main.');
    }
    if (!PR_RE.test(env.GITHUB_RUN_ID ?? '') || !SHA_RE.test(env.GITHUB_SHA ?? '')) throw new Error('GITHUB_RUN_ID or GITHUB_SHA is invalid.');
    return {
      mode: state === 'open' ? 'deploy' : 'cleanup',
      reason: `self-test (${state})`,
      pr: env.GITHUB_RUN_ID,
      prs: [env.GITHUB_RUN_ID],
      branch: `pr-${env.GITHUB_RUN_ID}`,
      headSha: env.GITHUB_SHA,
      runId: env.GITHUB_RUN_ID,
      projects,
    };
  }

  if (env.GITHUB_EVENT_NAME !== 'workflow_run') {
    throw new Error(`Call pages-deploy-preview from a workflow_run caller (event ${env.GITHUB_EVENT_NAME || '(empty)'}).`);
  }
  const run = event?.workflow_run;
  if (!run || typeof run !== 'object') throw new Error('The workflow_run event has no workflow_run.');
  if (run.event !== 'pull_request') return skip(`the triggering run is a ${run.event || '(empty)'} run, not pull_request`, projects);
  const headRepo = run.head_repository ?? {};
  if (headRepo.full_name !== repo || (event.repository?.id !== undefined && headRepo.id !== event.repository.id)) {
    return skip('fork pull request: nothing is published', projects);
  }
  if (run.actor?.login === DEPENDABOT || run.triggering_actor?.login === DEPENDABOT) {
    return skip('Dependabot pull request: nothing is published', projects);
  }
  const headSha = String(run.head_sha ?? '');
  if (!SHA_RE.test(headSha)) throw new Error('The triggering run has no valid head_sha.');
  const runId = String(run.id ?? '');
  if (!PR_RE.test(runId)) throw new Error('The triggering run has no valid id.');

  // By head branch, any state: the commits/<sha>/pulls list leaves out a
  // pull request closed without merging, whose preview must still go.
  const headBranch = String(run.head_branch ?? '');
  // Any name git allows; it is URL-encoded below, never used in a shell.
  if (headBranch === '' || headBranch.length > 255 || /[\u0000-\u001f\u007f]/.test(headBranch)) {
    throw new Error('The triggering run has no valid head_branch.');
  }
  const owner = repo.split('/')[0];
  const pulls =
    (await api(`/repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${headBranch}`)}&per_page=100`)) ?? [];
  const matches = pulls.filter((p) => p?.head?.sha === headSha && p?.head?.repo?.full_name === repo);
  if (matches.length === 0) return skip(`no pull request in ${repo} has head ${headSha}`, projects);
  for (const p of matches) {
    if (!PR_RE.test(String(p.number))) throw new Error('The pull request number is invalid.');
    if (p.state !== 'open' && p.state !== 'closed') throw new Error(`Unexpected pull request state ${p.state}.`);
  }
  if (matches.some((p) => p.user?.login === DEPENDABOT)) return skip('Dependabot pull request: nothing is published', projects);
  // One branch can carry several pull requests at the same commit. A run
  // whose build uploaded the site deploys the one open pull request; any
  // other run cleans up every closed one (whichever close started it; an
  // already deleted preview is a no-op). A reopened one is open: kept (#99).
  // So the caller's build must not run on the closed event.
  const open = matches.filter((p) => p.state === 'open');
  const allClosed = matches.filter((p) => p.state === 'closed').map((p) => String(p.number));
  const closed = allClosed.slice(0, 10);
  const warning =
    allClosed.length > closed.length ? `${allClosed.length} closed pull requests have head ${headSha}; cleaning the first 10 only` : '';
  let built = false;
  if (open.length === 1 && run.conclusion === 'success') {
    const listed = (await api(`/repos/${repo}/actions/runs/${runId}/artifacts?per_page=100`))?.artifacts ?? [];
    const names = new Set(listed.filter((a) => !a.expired).map((a) => a.name));
    built = projects.every((p) => names.has(p.artifact));
  }
  if (built) {
    const pr = String(open[0].number);
    return { mode: 'deploy', reason: 'open same-repository pull request', pr, prs: [pr], branch: `pr-${pr}`, headSha, runId, projects };
  }
  if (closed.length > 0) {
    // A run of another, open pull request at this commit that did not build
    // also lands here: its cleanup of an already deleted preview is a no-op.
    return { mode: 'cleanup', reason: `closed pull request(s) ${closed.join(', ')}`, warning, pr: closed[0], prs: closed, branch: `pr-${closed[0]}`, headSha, runId, projects };
  }
  if (open.length > 1) return skip(`${open.length} open pull requests have head ${headSha}; previews need exactly one`, projects);
  // No build in this run (the closed event's run after a reopen, a failed
  // run): keep whatever preview is there.
  return skip(`the triggering run finished ${run.conclusion || '(empty)'} without every listed artifact`, projects);
}

/**
 * Run inside the per-pull-request queue, before the token is read. Deploy
 * goes on only while the pull request is open at the same head; cleanup only
 * while it is closed (a reopened pull request keeps its preview, #99).
 */
export async function recheck(env, api) {
  const mode = env.MODE;
  if (mode !== 'deploy' && mode !== 'cleanup') throw new Error(`recheck: unexpected mode ${mode}.`);
  const state = env.SELF_TEST_STATE ?? '';
  let pr;
  if (state !== '') {
    if (!SELF_TEST_STATES.has(state)) throw new Error('self_test_state must be open, reopened or closed.');
    pr = { state: state === 'closed' ? 'closed' : 'open', head: { sha: env.HEAD_SHA } };
  } else {
    if (!PR_RE.test(env.PR_NUMBER ?? '')) throw new Error('recheck: PR_NUMBER is invalid.');
    pr = await api(`/repos/${env.GITHUB_REPOSITORY}/pulls/${env.PR_NUMBER}`);
  }
  if (mode === 'deploy') {
    if (pr?.state !== 'open') return { go: false, reason: 'the pull request was closed: no preview' };
    if (pr?.head?.sha !== env.HEAD_SHA) return { go: false, reason: 'the pull request has a newer head: its own run deploys' };
    return { go: true, reason: 'open at the same head' };
  }
  if (pr?.state !== 'closed') return { go: false, reason: 'the pull request was reopened: the preview is kept (#99)' };
  return { go: true, reason: 'closed' };
}

const CF_API = 'https://api.cloudflare.com/client/v4';
const MAX_PAGES = 200;
const PER_PAGE = 25;

/**
 * Deletes every preview deployment of one Pages project on one branch.
 * cf(method, pathname) returns the parsed Cloudflare JSON envelope.
 */
export async function cleanupPreview({ accountId, project, branch }, cf) {
  if (!/^[0-9a-f]{32}$/.test(accountId)) throw new Error('account_id must be 32 lower-case hex characters.');
  if (!/^pr-[1-9][0-9]{0,11}$/.test(branch)) throw new Error(`cleanup only deletes pr-<n> branches, not ${branch}.`);
  const base = `/accounts/${accountId}/pages/projects/${project}/deployments`;
  const ids = [];
  let truncated = true;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const body = await cf('GET', `${base}?env=preview&page=${page}&per_page=${PER_PAGE}`);
    const result = Array.isArray(body?.result) ? body.result : [];
    for (const d of result) {
      if (d?.deployment_trigger?.metadata?.branch === branch && d.environment !== 'production') ids.push(d.id);
    }
    // total_pages when the API gives it; else a short page is the last one.
    const total = Number(body?.result_info?.total_pages ?? 0);
    if (result.length === 0 || (total > 0 ? page >= total : result.length < PER_PAGE)) {
      truncated = false;
      break;
    }
  }
  for (const id of ids) {
    if (!/^[0-9a-f-]{8,64}$/.test(String(id))) throw new Error(`Unexpected deployment id ${JSON.stringify(id)}.`);
    await cf('DELETE', `${base}/${id}?force=true`);
  }
  // Newest first: what was found is deleted, but older pages were not read.
  if (truncated) {
    throw new Error(`Deleted ${ids.length}, but ${project} has more than ${MAX_PAGES} pages of preview deployments: check older ones by hand.`);
  }
  return ids.length;
}

export function artifactPattern(projects) {
  const names = [...new Set(projects.map((p) => p.artifact))];
  return names.length === 1 ? names[0] : `{${names.join(',')}}`;
}

function setOutput(name, value) {
  if (!process.env.GITHUB_OUTPUT) return;
  const text = String(value);
  if (text.includes('\n')) {
    const delim = `EOF_${randomBytes(12).toString('hex')}`;
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}<<${delim}\n${text}\n${delim}\n`);
  } else {
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${text}\n`);
  }
}

function githubApi(env) {
  const root = env.GITHUB_API_URL || 'https://api.github.com';
  return async (pathname) => {
    const res = await fetch(`${root}${pathname}`, {
      headers: {
        authorization: `Bearer ${env.GITHUB_TOKEN}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      },
    });
    if (!res.ok) throw new Error(`GitHub API ${pathname.split('?')[0]} returned ${res.status}.`);
    return res.json();
  };
}

function cloudflareApi(token) {
  return async (method, pathname) => {
    const res = await fetch(`${CF_API}${pathname}`, { method, headers: { authorization: `Bearer ${token}` } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body?.success === false) {
      const codes = (body?.errors ?? []).map((e) => e?.code).join(',');
      throw new Error(`Cloudflare ${method} ${pathname.split('?')[0]} returned ${res.status}${codes ? ` (${codes})` : ''}.`);
    }
    return body;
  };
}

async function main(command, env) {
  if (command === 'plan') {
    const event = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) : {};
    const plan = await planPreview(env, event, githubApi(env));
    console.log(`Mode ${plan.mode}${plan.branch ? ` on branch ${plan.branch}` : ''}: ${plan.reason}`);
    if (plan.warning) console.log(`::warning::${plan.warning}`);
    setOutput('mode', plan.mode);
    setOutput('pr', plan.pr);
    setOutput('prs', JSON.stringify(plan.prs));
    setOutput('branch', plan.branch);
    setOutput('head_sha', plan.headSha);
    setOutput('run_id', plan.runId);
    // download-artifact pattern: only the listed artifacts, each in its own
    // folder (a pattern always extracts to <path>/<name>).
    setOutput('artifacts', artifactPattern(plan.projects));
    setOutput('single', new Set(plan.projects.map((p) => p.artifact)).size === 1 ? 'true' : 'false');
    return;
  }
  if (command === 'recheck') {
    const r = await recheck(env, githubApi(env));
    console.log(`${r.go ? 'Going on' : 'Stopping'}: ${r.reason}`);
    if (!r.go) console.log(`::notice::${r.reason}`);
    setOutput('go', r.go ? 'true' : 'false');
    return;
  }
  if (command === 'cleanup') {
    const projects = parseProjects(env.PROJECTS);
    for (const { project } of projects) {
      if (env.DRY_RUN === 'true') {
        console.log(`dry_run: would delete the ${env.BRANCH} deployments of ${project}`);
        continue;
      }
      if (!env.CLOUDFLARE_API_TOKEN) throw new Error('The Cloudflare token was not read from Key Vault.');
      const n = await cleanupPreview(
        { accountId: env.CLOUDFLARE_ACCOUNT_ID ?? '', project, branch: env.BRANCH ?? '' },
        cloudflareApi(env.CLOUDFLARE_API_TOKEN),
      );
      console.log(`Deleted ${n} ${env.BRANCH} deployment(s) of ${project}.`);
    }
    return;
  }
  throw new Error(`Unknown command ${command}: use plan, recheck or cleanup.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv[2], process.env).catch((error) => {
    // Workflow command data: encode %, CR and LF (.github#197).
    const msg = (error instanceof Error ? error.message : String(error)).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
    console.error(`::error::${msg}`);
    process.exit(1);
  });
}
