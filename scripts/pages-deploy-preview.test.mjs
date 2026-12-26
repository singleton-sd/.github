// .github#129: pages-deploy-preview.yml plans from the triggering run and the
// GitHub API, publishes nothing for forks or Dependabot, keeps a reopened
// pull request's preview (#99) and never logs in as the App Configuration or
// release identities.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ALLOWED_TOKEN_SECRETS, APPROVED_CALLERS, REFUSED_CLIENT_IDS, artifactPattern, cleanupPreview, planPreview, recheck } from './pages-deploy-preview.mjs';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const REPO = 'singleton-sd/.github';
const CLIENT = '12e5d608-a6c7-4a4a-8aaf-c068e14daa48';
const RELEASE = '72b3e9de-7266-4b35-9ed9-06cbfb527f67';
const env = {
  PROJECTS: 'site-a=dist-a\nsite-b=dist-b',
  CLIENT_ID: CLIENT,
  KEY_VAULT_NAME: 'ssd-global-kv-prod-ae',
  TOKEN_SECRET_NAME: 'cloudflare-pages-api-token',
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
const pull = (over = {}) => ({ number: 7, state: 'open', user: { login: 'someone' }, head: { sha: SHA, ref: 'feat/x', repo: { full_name: REPO } }, ...over });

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
  // The release app is refused by its literal client ID too, with no
  // AZURE_RELEASE_CLIENT_ID variable set (missing or environment-scoped).
  assert.equal(REFUSED_CLIENT_IDS.has(RELEASE), true);
  await assert.rejects(planPreview({ ...env, CLIENT_ID: RELEASE, RELEASE_CLIENT_ID: undefined }, runEvent(), api), /release identity/);
  await assert.rejects(planPreview({ ...env, PROJECTS: 'site-a=..' }, runEvent(), api), /must not start with/);
  await assert.rejects(planPreview({ ...env, GITHUB_REF: 'refs/heads/feature' }, runEvent(), api), /refs\/heads\/main/);
  await assert.rejects(planPreview({ ...env, GITHUB_EVENT_NAME: 'pull_request' }, runEvent(), api), /workflow_run/);
  // Any caller may dry-run with no client_id.
  const site = { ...env, GITHUB_REPOSITORY: 'singleton-sd/site', CLIENT_ID: '', DRY_RUN: 'true' };
  const ev = runEvent({ head_repository: { id: 1, full_name: 'singleton-sd/site' } });
  const pulls = [pull({ head: { sha: SHA, repo: { full_name: 'singleton-sd/site' } } })];
  assert.equal((await planPreview(site, ev, fakeApi({ pulls }).api)).mode, 'deploy');
});

test('the token is read only from the Cloudflare Pages token secret, never the release vault', async () => {
  const { api } = fakeApi();
  assert.deepEqual([...ALLOWED_TOKEN_SECRETS], ['ssd-global-kv-prod-ae/cloudflare-pages-api-token']);
  const release = { KEY_VAULT_NAME: 'ssd-devtools-kv-prod-ae', TOKEN_SECRET_NAME: 'github-singleton-release-app-private-key' };
  for (const over of [
    release,
    { KEY_VAULT_NAME: 'ssd-devtools-kv-prod-ae' },
    { TOKEN_SECRET_NAME: 'github-singleton-release-app-private-key' },
    { KEY_VAULT_NAME: '' },
    { TOKEN_SECRET_NAME: undefined },
    // Exactly what the login step reads: no trimming.
    { TOKEN_SECRET_NAME: 'cloudflare-pages-api-token\n' },
    { KEY_VAULT_NAME: ' ssd-global-kv-prod-ae' },
  ]) {
    await assert.rejects(planPreview({ ...env, ...over }, runEvent(), api), /not the Cloudflare Pages token/, JSON.stringify(over));
    // On a dry run too, so a caller learns it while it is still wired dry.
    await assert.rejects(planPreview({ ...env, ...over, DRY_RUN: 'true' }, runEvent(), api), /not the Cloudflare Pages token/);
  }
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
  const base = { ...env, PR_NUMBER: '7', HEAD_SHA: SHA, RUN_ID: '99' };
  const ev = runEvent();
  assert.equal((await recheck({ ...base, MODE: 'cleanup' }, ev, api(pull({ state: 'open' })))).go, false);
  const closed = await recheck({ ...base, MODE: 'cleanup' }, ev, api(pull({ state: 'closed' })));
  assert.equal(closed.go, true);
  // The download is built from the inputs and the checked run id.
  assert.deepEqual(closed.download, { runId: '99', artifacts: '{dist-a,dist-b}', single: false });
  // A closed pull request with another head is not this run's: kept here.
  assert.equal((await recheck({ ...base, MODE: 'cleanup' }, ev, api(pull({ state: 'closed', head: { sha: OTHER, ref: 'feat/x', repo: { full_name: REPO } } })))).go, false);
  assert.equal((await recheck({ ...base, MODE: 'deploy' }, ev, api(pull()))).go, true);
  assert.equal((await recheck({ ...base, MODE: 'deploy' }, ev, api(pull({ state: 'closed' })))).go, false);
  assert.equal((await recheck({ ...base, MODE: 'deploy' }, ev, api(pull({ head: { sha: OTHER, ref: 'feat/x', repo: { full_name: REPO } } })))).go, false);
  const none = async () => assert.fail('no API call in self-test');
  const st = { ...base, GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ID: '51765577288', GITHUB_SHA: SHA, WORKFLOW_REPOSITORY: REPO, PR_NUMBER: '51765577288', RUN_ID: '51765577288' };
  assert.equal((await recheck({ ...st, MODE: 'cleanup', SELF_TEST_STATE: 'reopened' }, {}, none)).go, false);
  assert.equal((await recheck({ ...st, MODE: 'cleanup', SELF_TEST_STATE: 'closed' }, {}, none)).go, true);
  await assert.rejects(recheck({ ...st, MODE: 'deploy', SELF_TEST_STATE: 'open', RUN_ID: '99' }, {}, none), /self-test run/);
  await assert.rejects(recheck({ ...st, MODE: 'deploy', SELF_TEST_STATE: 'open', GITHUB_REPOSITORY: 'singleton-sd/site' }, {}, none), /no approved preview credential/);
  await assert.rejects(recheck({ ...st, MODE: 'deploy', SELF_TEST_STATE: 'open', WORKFLOW_REPOSITORY: 'x/y' }, {}, none), /only for this repository/);
  await assert.rejects(recheck({ ...st, MODE: 'cleanup', SELF_TEST_STATE: 'closed', GITHUB_EVENT_NAME: 'workflow_dispatch' }, {}, none), /push to main/);
  await assert.rejects(recheck({ ...base, MODE: 'other' }, ev, none), /unexpected mode/);
});

test('recheck: the token-holding jobs trust nothing from plan, which may run on a caller-picked runner', async () => {
  const api = (pr) => async () => pr;
  const base = { ...env, PR_NUMBER: '7', HEAD_SHA: SHA, RUN_ID: '99', MODE: 'deploy' };
  const ev = runEvent();
  // The caller gate runs again on the hosted runner, whatever plan said.
  await assert.rejects(recheck({ ...base, GITHUB_REPOSITORY: 'singleton-sd/site' }, ev, api(pull())), /no approved preview credential/);
  await assert.rejects(recheck({ ...base, CLIENT_ID: RELEASE }, ev, api(pull())), /release identity/);
  await assert.rejects(recheck({ ...base, KEY_VAULT_NAME: 'ssd-devtools-kv-prod-ae' }, ev, api(pull())), /not the Cloudflare Pages token/);
  await assert.rejects(recheck({ ...base, GITHUB_REF: 'refs/heads/x' }, ev, api(pull())), /refs\/heads\/main/);
  await assert.rejects(recheck({ ...base, GITHUB_EVENT_NAME: 'push' }, ev, api(pull())), /not workflow_run/);
  // Run id and head commit must be the triggering run's, from the event file.
  for (const [over, evOver] of [
    [{ RUN_ID: '100' }, {}],
    [{ HEAD_SHA: OTHER }, {}],
    [{}, { event: 'push' }],
    [{}, { head_repository: { id: 2, full_name: 'evil/.github' } }],
    [{}, { head_repository: { id: 2, full_name: REPO } }],
    [{}, { actor: { login: 'dependabot[bot]' } }],
  ]) {
    await assert.rejects(recheck({ ...base, ...over }, runEvent(evOver), api(pull())), /does not match the triggering/, JSON.stringify([over, evOver]));
  }
  // Only a successful run deploys (cleanup runs whatever it concluded).
  await assert.rejects(recheck(base, runEvent({ conclusion: 'failure' }), api(pull())), /not success/);
  assert.equal((await recheck({ ...base, MODE: 'cleanup' }, runEvent({ conclusion: 'skipped' }), api(pull({ state: 'closed' })))).go, true);
  // The pull request must be on the run's branch, not another one at the same commit.
  await assert.rejects(recheck(base, ev, api(pull({ head: { sha: SHA, ref: 'other', repo: { full_name: REPO } } }))), /triggering run's branch/);
  // The pull request itself must be a same-repository one.
  await assert.rejects(recheck(base, ev, api(pull({ head: { sha: SHA, repo: { full_name: 'evil/x' } } }))), /not a same-repository/);
  await assert.rejects(recheck({ ...base, MODE: 'cleanup' }, ev, api(pull({ state: 'closed', user: { login: 'dependabot[bot]' } }))), /not a same-repository/);
  // A dry run from any caller still re-reads, with no client_id.
  const site = { ...base, GITHUB_REPOSITORY: 'singleton-sd/site', CLIENT_ID: '', DRY_RUN: 'true' };
  const siteEv = runEvent({ head_repository: { id: 1, full_name: 'singleton-sd/site' } });
  assert.equal((await recheck(site, siteEv, api(pull({ head: { sha: SHA, ref: 'feat/x', repo: { full_name: 'singleton-sd/site' } } })))).go, true);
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
  // The artifact comes from the triggering run as the re-read checked it,
  // never from an input or a plan output, and only after the re-read.
  assert.match(all.deploy, /run-id: \$\{\{ steps\.recheck\.outputs\.run_id \}\}/);
  assert.match(all.deploy, /pattern: \$\{\{ steps\.recheck\.outputs\.artifacts \}\}/);
  assert.ok(all.deploy.indexOf('Re-read the pull request') < all.deploy.indexOf('Download the build outputs'));
  assert.doesNotMatch(all.deploy, /needs\.plan\.outputs\.(artifacts|single|run_id \}\}\n\s+github-token)/);
  assert.match(all.cleanup, /pr: \$\{\{ fromJSON\(needs\.plan\.outputs\.prs\) \}\}/);
  assert.match(all.cleanup, /BRANCH: pr-\$\{\{ matrix\.pr \}\}/);
  // One matched artifact is extracted straight into path (download-artifact),
  // so its path must already end in the artifact name.
  assert.match(all.deploy, /path: \$\{\{ steps\.recheck\.outputs\.single == 'true' && format\('\{0\}\/outputs\/\{1\}', runner\.temp, steps\.recheck\.outputs\.artifacts\)/);
  assert.doesNotMatch(wf, /secrets:\s*inherit/);
});

test('workflow: the token-holding jobs run on GitHub-hosted ubuntu-latest, runs_on picks the plan runner only', () => {
  assert.match(all.plan, /runs-on: \$\{\{ fromJSON\(inputs\.runs_on != '' && inputs\.runs_on \|\|/);
  for (const job of ['deploy', 'cleanup']) {
    assert.match(all[job], /^ {4}runs-on: ubuntu-latest$/m, job);
    assert.doesNotMatch(all[job], /inputs\.runs_on|"self-hosted"/, job);
    // The re-read on the hosted runner gets everything the gate checks.
    const re = all[job].slice(all[job].indexOf('Re-read the pull request'));
    for (const key of ['RUN_ID', 'PROJECTS', 'CLIENT_ID', 'RELEASE_CLIENT_ID', 'KEY_VAULT_NAME', 'TOKEN_SECRET_NAME', 'DRY_RUN', 'WORKFLOW_REPOSITORY']) {
      assert.match(re.slice(0, re.indexOf('run: node')), new RegExp(`\\n\\s+${key}: `), `${job} ${key}`);
    }
  }
  // The deploy branch comes from the number the re-read checked.
  assert.match(all.deploy, /BRANCH: pr-\$\{\{ needs\.plan\.outputs\.pr \}\}/);
  assert.doesNotMatch(all.deploy, /needs\.plan\.outputs\.branch/);
  const allow = JSON.parse(readFileSync(path.join(here, 'runner-allowlist.json'), 'utf8')).jobs;
  for (const job of ['deploy', 'cleanup']) {
    const entry = allow.find((e) => e.repo === 'singleton-sd/.github' && e.workflow === 'pages-deploy-preview.yml' && e.job === job);
    assert.ok(entry && /pull request code/.test(entry.reason), job);
  }
});

test('input-derived text in workflow commands and log lines is encoded (#246)', () => {
  const BAD = 'x\r\n::stop-commands::y%';
  const script = path.join(here, 'pages-deploy-preview.mjs');
  const base = { PATH: process.env.PATH, PROJECTS: 'site-a=dist-a', KEY_VAULT_NAME: env.KEY_VAULT_NAME, TOKEN_SECRET_NAME: env.TOKEN_SECRET_NAME, DRY_RUN: 'true' };
  const plan = spawnSync(process.execPath, [script, 'plan'], { env: { ...base, GITHUB_EVENT_NAME: BAD }, encoding: 'utf8' });
  assert.equal(plan.status, 1);
  assert.match(plan.stderr, /::error::Call pages-deploy-preview from a workflow_run caller \(event x%0D%0A::stop-commands::y%25\)/);
  const clean = spawnSync(process.execPath, [script, 'cleanup'], { env: { ...base, BRANCH: BAD }, encoding: 'utf8' });
  assert.equal(clean.status, 0);
  for (const out of [plan.stdout, plan.stderr, clean.stdout, clean.stderr]) {
    assert.doesNotMatch(out, /^::stop-commands::/m);
  }
  assert.match(clean.stdout, /would delete the x\\u000d\\u000a::stop-commands::y% deployments/);
});
