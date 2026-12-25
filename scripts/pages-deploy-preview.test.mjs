// .github#129: pages-deploy-preview.yml plans from the triggering run and the
// GitHub API, publishes nothing for forks or Dependabot, keeps a reopened
// pull request's preview (#99) and never logs in as the App Configuration or
// release identities.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { APPROVED_CALLERS, artifactPattern, cleanupPreview, planPreview, recheck } from './pages-deploy-preview.mjs';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const REPO = 'singleton-sd/.github';
const CLIENT = '12e5d608-a6c7-4a4a-8aaf-c068e14daa48';
const env = {
  PROJECTS: 'site-a=dist-a\nsite-b=dist-b',
  CLIENT_ID: CLIENT,
  DRY_RUN: 'false',
  GITHUB_REPOSITORY: REPO,
  GITHUB_EVENT_NAME: 'workflow_run',
  GITHUB_REF: 'refs/heads/main',
};
const runEvent = (over = {}) => ({
  repository: { id: 1 },
  workflow_run: {
    id: 99,
    event: 'pull_request',
    conclusion: 'success',
    head_sha: SHA,
    head_branch: 'feat/x',
    head_repository: { id: 1, full_name: REPO },
    actor: { login: 'someone' },
    triggering_actor: { login: 'someone' },
    ...over,
  },
});
const pull = (over = {}) => ({ number: 7, state: 'open', user: { login: 'someone' }, head: { sha: SHA, repo: { full_name: REPO } }, ...over });

function fakeApi({ pulls = [pull()], artifacts = ['dist-a', 'dist-b'], expired = [] } = {}) {
  const calls = [];
  const api = async (p) => {
    calls.push(p);
    if (p.includes('/pulls?state=all')) return pulls;
    if (p.includes('/artifacts')) {
      return { artifacts: [...artifacts.map((name) => ({ name, expired: false })), ...expired.map((name) => ({ name, expired: true }))] };
    }
    throw new Error(`unexpected ${p}`);
  };
  return { api, calls };
}

test('a same-repository open pull request deploys to pr-<n>, number and head from the run and the API', async () => {
  const { api, calls } = fakeApi();
  const p = await planPreview(env, runEvent(), api);
  assert.equal(p.mode, 'deploy');
  assert.equal(p.pr, '7');
  assert.equal(p.branch, 'pr-7');
  assert.equal(p.headSha, SHA);
  assert.equal(p.runId, '99');
  assert.deepEqual(calls, [
    `/repos/${REPO}/pulls?state=all&head=singleton-sd%3Afeat%2Fx&per_page=100`,
    `/repos/${REPO}/actions/runs/99/artifacts?per_page=100`,
  ]);
  await assert.rejects(planPreview(env, runEvent({ head_branch: 'a\nb' }), api), /head_branch/);
});

test('a fork publishes nothing and makes no API call', async () => {
  const { api, calls } = fakeApi();
  for (const headRepo of [{ id: 2, full_name: 'evil/.github' }, { id: 2, full_name: REPO }, {}, undefined]) {
    const p = await planPreview(env, runEvent({ head_repository: headRepo }), api);
    assert.equal(p.mode, 'skip', JSON.stringify(headRepo));
    assert.match(p.reason, /fork/);
  }
  assert.deepEqual(calls, []);
});

test('Dependabot and non-pull-request runs publish nothing', async () => {
  const { api } = fakeApi();
  assert.equal((await planPreview(env, runEvent({ actor: { login: 'dependabot[bot]' } }), api)).mode, 'skip');
  assert.equal((await planPreview(env, runEvent({ triggering_actor: { login: 'dependabot[bot]' } }), api)).mode, 'skip');
  assert.equal((await planPreview(env, runEvent(), fakeApi({ pulls: [pull({ user: { login: 'dependabot[bot]' } })] }).api)).mode, 'skip');
  for (const event of ['push', 'pull_request_target', 'workflow_dispatch', '']) {
    assert.equal((await planPreview(env, runEvent({ event }), api)).mode, 'skip', event);
  }
});

test('the pull request must have this head in this repository, exactly once', async () => {
  const none = await planPreview(env, runEvent(), fakeApi({ pulls: [pull({ head: { sha: OTHER, repo: { full_name: REPO } } })] }).api);
  assert.equal(none.mode, 'skip');
  const fork = await planPreview(env, runEvent(), fakeApi({ pulls: [pull({ head: { sha: SHA, repo: { full_name: 'evil/x' } } })] }).api);
  assert.equal(fork.mode, 'skip');
  const two = await planPreview(env, runEvent(), fakeApi({ pulls: [pull(), pull({ number: 8 })] }).api);
  assert.equal(two.mode, 'skip');
  assert.match(two.reason, /exactly one/);
  // Several pull requests at the same commit: the open one deploys from a
  // build run; any other run cleans every closed one.
  const c10 = pull({ number: 10, state: 'closed' });
  const reused = await planPreview(env, runEvent(), fakeApi({ pulls: [c10, pull({ number: 11 })] }).api);
  assert.equal(reused.mode, 'deploy');
  assert.equal(reused.pr, '11');
  const closeOf10 = await planPreview(env, runEvent(), fakeApi({ artifacts: [], pulls: [c10, pull({ number: 11 })] }).api);
  assert.equal(closeOf10.mode, 'cleanup');
  assert.deepEqual(closeOf10.prs, ['10']);
  const bothClosed = await planPreview(env, runEvent(), fakeApi({ artifacts: [], pulls: [c10, pull({ number: 11, state: 'closed' })] }).api);
  assert.deepEqual(bothClosed.prs, ['10', '11']);
  const many = Array.from({ length: 12 }, (_, i) => pull({ number: 20 + i, state: 'closed' }));
  const capped = await planPreview(env, runEvent(), fakeApi({ artifacts: [], pulls: many }).api);
  assert.equal(capped.prs.length, 10);
  assert.match(capped.warning, /first 10 only/);
  const twoOpenOneClosed = await planPreview(env, runEvent(), fakeApi({ pulls: [pull(), pull({ number: 8 }), c10] }).api);
  assert.deepEqual([twoOpenOneClosed.mode, twoOpenOneClosed.prs], ['cleanup', ['10']]);
  assert.equal((await planPreview(env, runEvent({ head_branch: 'feat/a+b' }), fakeApi().api)).mode, 'deploy');
});

test('an open pull request deploys only after a successful run that uploaded every artifact', async () => {
  assert.equal((await planPreview(env, runEvent({ conclusion: 'failure' }), fakeApi().api)).mode, 'skip');
  assert.equal((await planPreview(env, runEvent({ conclusion: 'skipped' }), fakeApi().api)).mode, 'skip');
  // The reopened pull request's closed-event run uploaded nothing: no
  // deploy from it, and no cleanup either (#99).
  assert.equal((await planPreview(env, runEvent(), fakeApi({ artifacts: [] }).api)).mode, 'skip');
  assert.equal((await planPreview(env, runEvent(), fakeApi({ artifacts: ['dist-a'], expired: ['dist-b'] }).api)).mode, 'skip');
});

test('a closed pull request, merged or not, plans cleanup whatever the run concluded', async () => {
  for (const conclusion of ['success', 'skipped', 'failure']) {
    const p = await planPreview(env, runEvent({ conclusion }), fakeApi({ pulls: [pull({ state: 'closed' })], artifacts: [] }).api);
    assert.equal(p.mode, 'cleanup', conclusion);
    assert.deepEqual(p.prs, ['7']);
  }
});

test('no live run outside an approved caller, off main, or as the App Configuration identity', async () => {
  const { api } = fakeApi();
  assert.deepEqual([...APPROVED_CALLERS], [REPO]);
  await assert.rejects(planPreview({ ...env, GITHUB_REPOSITORY: 'singleton-sd/site' }, runEvent(), api), /no approved preview credential/);
  await assert.rejects(planPreview({ ...env, CLIENT_ID: '4764ad98-0805-485d-8167-123cb7e90f63' }, runEvent(), api), /App Configuration/);
  await assert.rejects(planPreview({ ...env, CLIENT_ID: '' }, runEvent(), api), /client_id/);
  await assert.rejects(planPreview({ ...env, RELEASE_CLIENT_ID: CLIENT.toUpperCase() }, runEvent(), api), /release identity/);
  await assert.rejects(planPreview({ ...env, PROJECTS: 'site-a=..' }, runEvent(), api), /must not start with/);
  await assert.rejects(planPreview({ ...env, GITHUB_REF: 'refs/heads/feature' }, runEvent(), api), /refs\/heads\/main/);
  await assert.rejects(planPreview({ ...env, GITHUB_EVENT_NAME: 'pull_request' }, runEvent(), api), /workflow_run/);
  // Any caller may dry-run with no client_id.
  const site = { ...env, GITHUB_REPOSITORY: 'singleton-sd/site', CLIENT_ID: '', DRY_RUN: 'true' };
  const ev = runEvent({ head_repository: { id: 1, full_name: 'singleton-sd/site' } });
  const pulls = [pull({ head: { sha: SHA, repo: { full_name: 'singleton-sd/site' } } })];
  assert.equal((await planPreview(site, ev, fakeApi({ pulls }).api)).mode, 'deploy');
});

test('self_test_state works only in this repository, live only on a push to main', async () => {
  const st = { ...env, GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ID: '51765577288', GITHUB_SHA: SHA, WORKFLOW_REPOSITORY: REPO };
  const noApi = async () => assert.fail('self-test makes no API call');
  assert.equal((await planPreview({ ...st, SELF_TEST_STATE: 'open' }, {}, noApi)).mode, 'deploy');
  const r = await planPreview({ ...st, SELF_TEST_STATE: 'reopened' }, {}, noApi);
  assert.equal(r.mode, 'cleanup');
  assert.equal(r.branch, 'pr-51765577288');
  await assert.rejects(planPreview({ ...st, SELF_TEST_STATE: 'open', WORKFLOW_REPOSITORY: 'x/y' }, {}, noApi), /only for this repository/);
  await assert.rejects(planPreview({ ...st, SELF_TEST_STATE: 'open', GITHUB_EVENT_NAME: 'pull_request' }, {}, noApi), /push to main/);
  await assert.rejects(planPreview({ ...st, SELF_TEST_STATE: 'nope' }, {}, noApi), /open, reopened or closed/);
  const dry = await planPreview({ ...st, SELF_TEST_STATE: 'closed', GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/1/merge', DRY_RUN: 'true' }, {}, noApi);
  assert.equal(dry.mode, 'cleanup');
});

test('recheck: cleanup keeps a reopened pull request, deploy stops when closed or moved (#99)', async () => {
  const api = (pr) => async (p) => {
    assert.equal(p, `/repos/${REPO}/pulls/7`);
    return pr;
  };
  const base = { GITHUB_REPOSITORY: REPO, PR_NUMBER: '7', HEAD_SHA: SHA };
  assert.equal((await recheck({ ...base, MODE: 'cleanup' }, api(pull({ state: 'open' })))).go, false);
  assert.equal((await recheck({ ...base, MODE: 'cleanup' }, api(pull({ state: 'closed' })))).go, true);
  assert.equal((await recheck({ ...base, MODE: 'deploy' }, api(pull()))).go, true);
  assert.equal((await recheck({ ...base, MODE: 'deploy' }, api(pull({ state: 'closed' })))).go, false);
  assert.equal((await recheck({ ...base, MODE: 'deploy' }, api(pull({ head: { sha: OTHER } })))).go, false);
  const none = async () => assert.fail('no API call in self-test');
  assert.equal((await recheck({ ...base, MODE: 'cleanup', SELF_TEST_STATE: 'reopened' }, none)).go, false);
  assert.equal((await recheck({ ...base, MODE: 'cleanup', SELF_TEST_STATE: 'closed' }, none)).go, true);
  await assert.rejects(recheck({ ...base, MODE: 'other' }, none), /unexpected mode/);
});

test('cleanup deletes only this branch\'s preview deployments, across pages, with force', async () => {
  const account = 'f'.repeat(32);
  const dep = (id, branch, environment = 'preview') => ({ id, environment, deployment_trigger: { metadata: { branch } } });
  const pages = {
    1: { result: [dep('11111111-0000', 'pr-7'), dep('22222222-0000', 'pr-70')], result_info: { total_pages: 2 } },
    2: { result: [dep('33333333-0000', 'pr-7'), dep('44444444-0000', 'pr-7', 'production')], result_info: { total_pages: 2 } },
  };
  const calls = [];
  const cf = async (method, p) => {
    calls.push(`${method} ${p}`);
    if (method === 'GET') return pages[Number(/page=(\d+)/.exec(p)[1])];
    return { success: true };
  };
  const n = await cleanupPreview({ accountId: account, project: 'site-a', branch: 'pr-7' }, cf);
  assert.equal(n, 2);
  const base = `/accounts/${account}/pages/projects/site-a/deployments`;
  assert.deepEqual(calls.filter((c) => c.startsWith('DELETE')), [
    `DELETE ${base}/11111111-0000?force=true`,
    `DELETE ${base}/33333333-0000?force=true`,
  ]);
  await assert.rejects(cleanupPreview({ accountId: account, project: 'site-a', branch: 'main' }, cf), /pr-<n>/);
  // No total_pages: a full page means read on, a short one is the last.
  const full = Array.from({ length: 25 }, (_, i) => dep(`aaaaaaaa-${String(i).padStart(4, '0')}`, i === 3 ? 'pr-7' : 'pr-1'));
  const noTotal = { 1: { result: full }, 2: { result: [dep('bbbbbbbb-0000', 'pr-7')] } };
  const seen = [];
  const cf2 = async (method, p) => {
    seen.push(`${method} ${p}`);
    return method === 'GET' ? noTotal[Number(/page=(\d+)/.exec(p)[1])] : { success: true };
  };
  assert.equal(await cleanupPreview({ accountId: account, project: 'site-a', branch: 'pr-7' }, cf2), 2);
  // More pages than the cap: what was found is deleted, then it fails.
  const deleted = [];
  const endless = async (method, p) => {
    if (method === 'DELETE') deleted.push(p);
    return method === 'GET' ? { result: [dep('cccccccc-0000', 'pr-7')], result_info: { total_pages: 9999 } } : { success: true };
  };
  await assert.rejects(cleanupPreview({ accountId: account, project: 'site-a', branch: 'pr-7' }, endless), /more than 200 pages/);
  assert.equal(deleted.length, 200);
  await assert.rejects(cleanupPreview({ accountId: 'x', project: 'site-a', branch: 'pr-7' }, cf), /account_id/);
});

test('artifactPattern downloads only the listed artifacts', () => {
  assert.equal(artifactPattern([{ artifact: 'a' }]), 'a');
  assert.equal(artifactPattern([{ artifact: 'a' }, { artifact: 'b' }, { artifact: 'a' }]), '{a,b}');
});

// Workflow shape.
const here = path.dirname(fileURLToPath(import.meta.url));
const wf = readFileSync(path.join(here, '..', '.github', 'workflows', 'pages-deploy-preview.yml'), 'utf8');
function jobs(src) {
  const body = src.slice(src.indexOf('\njobs:\n') + 7);
  const out = {};
  let name = null;
  for (const line of body.split('\n')) {
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (m) {
      name = m[1];
      out[name] = '';
    } else if (/^\S/.test(line)) {
      break;
    } else if (name) {
      out[name] += `${line}\n`;
    }
  }
  return out;
}
const all = jobs(wf);

test('workflow: called only, plan has no id-token, deploy and cleanup share the per-pull-request queue', () => {
  assert.deepEqual(Object.keys(all), ['plan', 'deploy', 'cleanup']);
  assert.match(wf, /^on:\n {2}workflow_call:\n/m);
  assert.doesNotMatch(wf, /^\s+(pull_request|pull_request_target|push):/m);
  assert.doesNotMatch(all.plan, /id-token/);
  assert.match(wf, /^permissions: \{\}$/m);
  for (const job of ['deploy', 'cleanup']) {
    assert.match(all[job], /id-token: write/);
    // The same group for one pull request: deploy's planned pr, cleanup's matrix pr.
    const prExpr = job === 'deploy' ? 'needs\\.plan\\.outputs\\.pr' : 'matrix\\.pr';
    assert.match(all[job], new RegExp(`group: pages-deploy-preview-\\$\\{\\{ github\\.repository \\}\\}-pr-\\$\\{\\{ ${prExpr} \\}\\}\\n\\s+cancel-in-progress: false\\n\\s+queue: max`));
    // The re-read comes before the token, and the token only when it says go.
    const re = all[job].indexOf('Re-read the pull request');
    const login = all[job].indexOf('Read the Cloudflare token');
    assert.ok(re > 0 && login > re, job);
    assert.match(all[job].slice(login, login + 200), /steps\.recheck\.outputs\.go == 'true'/);
  }
  // No default identity: the App Configuration client ID is never a default.
  assert.doesNotMatch(wf, /4764ad98-0805-485d-8167-123cb7e90f63/);
  assert.match(all.plan, /RELEASE_CLIENT_ID: \$\{\{ vars\.AZURE_RELEASE_CLIENT_ID \}\}/);
  assert.match(wf, /client_id:\n(?:\s+.*\n)*?\s+default: ""\n/);
  // The artifact comes from the planned run, never from an input.
  assert.match(all.deploy, /run-id: \$\{\{ needs\.plan\.outputs\.run_id \}\}/);
  assert.match(all.cleanup, /pr: \$\{\{ fromJSON\(needs\.plan\.outputs\.prs\) \}\}/);
  assert.match(all.cleanup, /BRANCH: pr-\$\{\{ matrix\.pr \}\}/);
  // One matched artifact is extracted straight into path (download-artifact),
  // so its path must already end in the artifact name.
  assert.match(all.deploy, /path: \$\{\{ needs\.plan\.outputs\.single == 'true' && format\('\{0\}\/outputs\/\{1\}', runner\.temp, needs\.plan\.outputs\.artifacts\)/);
  assert.doesNotMatch(wf, /secrets:\s*inherit/);
});
