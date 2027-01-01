import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseProjects, planDeploy } from './pages-deploy-app-plan.mjs';

const CHECK = fileURLToPath(new URL('pages-deploy-app-check-project.sh', import.meta.url));
const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');

const base = { PROJECTS: 'partner-portal=portal-dist\nselftest-b=b-dist', GITHUB_REPOSITORY: 'o/r', DRY_RUN: 'false' };

test('push to main deploys production to every project', () => {
  const p = planDeploy({ ...base, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' });
  assert.equal(p.mode, 'production');
  assert.equal(p.branch, 'main');
  assert.deepEqual(p.projects, [
    { project: 'partner-portal', artifact: 'portal-dist' },
    { project: 'selftest-b', artifact: 'b-dist' },
  ]);
  assert.equal(planDeploy({ ...base, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main' }).mode, 'production');
  assert.equal(
    planDeploy({ ...base, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/release', PRODUCTION_BRANCH: 'release' }).branch,
    'release',
  );
});

test('a same-repo pull request only plans a preview, on a dry run', () => {
  const base = { PROJECTS: 'a=b', GITHUB_REPOSITORY: 'o/r', DRY_RUN: 'true' };
  assert.throws(
    () => planDeploy({ ...base, DRY_RUN: 'false', GITHUB_EVENT_NAME: 'pull_request', PR_NUMBER: '7', HEAD_REPO: 'o/r' }),
    /A pull request never deploys/,
  );
  const p = planDeploy({ ...base, GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/7/merge', PR_NUMBER: '7', HEAD_REPO: 'o/r' });
  assert.equal(p.mode, 'preview');
  assert.equal(p.branch, 'pr-7');
  // Even a PR whose head branch is main stays a preview.
  const q = planDeploy({ ...base, GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/heads/main', PR_NUMBER: '8', HEAD_REPO: 'o/r' });
  assert.equal(q.mode, 'preview');
  assert.throws(
    () => planDeploy({ ...base, GITHUB_EVENT_NAME: 'pull_request', PR_NUMBER: '7', HEAD_REPO: 'o/r', PRODUCTION_BRANCH: 'pr-7' }),
    /would be the production branch/,
  );
  assert.throws(() => planDeploy({ ...base, GITHUB_EVENT_NAME: 'pull_request', HEAD_REPO: 'o/r' }), /PR_NUMBER/);
});

test('a fork pull request is skipped', () => {
  const p = planDeploy({ ...base, GITHUB_EVENT_NAME: 'pull_request', PR_NUMBER: '9', HEAD_REPO: 'evil/r' });
  assert.equal(p.mode, 'skip');
  assert.equal(planDeploy({ ...base, GITHUB_EVENT_NAME: 'pull_request', PR_NUMBER: '9', HEAD_REPO: '' }).mode, 'skip');
});

test('other events and refs are refused unless dry_run', () => {
  for (const [event, ref] of [
    ['push', 'refs/heads/feature'],
    ['push', 'refs/tags/v1'],
    ['workflow_dispatch', 'refs/heads/feature'],
  ]) {
    assert.throws(() => planDeploy({ ...base, GITHUB_EVENT_NAME: event, GITHUB_REF: ref }), /deploys production only/, `${event} ${ref}`);
  }
  const d = planDeploy({ ...base, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/feature', DRY_RUN: 'true' });
  assert.equal(d.mode, 'preview');
  assert.equal(d.branch, 'dry-run');
  assert.throws(() => planDeploy({ ...base, DRY_RUN: 'yes' }), /dry_run/);
});

test('every event but push, workflow_dispatch and pull_request is refused, dry run or not (.github#463)', () => {
  for (const event of ['pull_request_target', 'schedule', 'workflow_run', 'issue_comment', 'repository_dispatch', 'merge_group', 'release', '']) {
    for (const DRY_RUN of ['true', 'false']) {
      assert.throws(() => planDeploy({ ...base, DRY_RUN, GITHUB_EVENT_NAME: event, GITHUB_REF: 'refs/heads/main', PR_NUMBER: '7', HEAD_REPO: 'o/r' }), /does not run for the event/, event);
    }
  }
});

test('only a listed project of the same repository deploys, on a push or dispatch (.github#463)', () => {
  const lines = read('pages-deploy-app-projects.txt').trimEnd().split('\n');
  for (const line of lines) assert.match(line, /^singleton-sd\/[A-Za-z0-9._-]+ [a-z0-9][a-z0-9-]{0,57}$/);
  const projects = lines.map((line) => line.split(' ')[1]);
  assert.equal(new Set(projects).size, projects.length, 'a project is listed twice');
  const check = (env) => spawnSync('bash', [CHECK], { encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_EVENT_NAME: 'push', ...env } });
  // Every project the live self-test deploys, and the kit-ui Storybook.
  const live = read('../.github/workflows/self-test.yml').match(/^ {8}(ssd-selftest-[a-z]+)=/gm).map((line) => line.trim().slice(0, -1));
  assert.deepEqual(live, ['ssd-selftest-a', 'ssd-selftest-b']);
  for (const PROJECT of live) assert.equal(check({ GITHUB_REPOSITORY: 'singleton-sd/.github', PROJECT }).status, 0);
  const kit = { GITHUB_REPOSITORY: 'singleton-sd/kit-ui', PROJECT: 'ssd-kit-ui-storybook' };
  assert.equal(check(kit).status, 0);
  assert.equal(check({ ...kit, GITHUB_EVENT_NAME: 'workflow_dispatch' }).status, 0);
  for (const [wrong, message] of [
    [{ PROJECT: 'ssd-selftest-a' }, /singleton-sd\/kit-ui may not deploy the Pages project ssd-selftest-a/],
    [{ PROJECT: 'ssd-kit-ui' }, /may not deploy.*start a new run with dry_run off.*resume_tag/],
    [{ GITHUB_REPOSITORY: 'singleton-sd/new' }, /may not deploy/],
    [{ GITHUB_REPOSITORY: 'x-singleton-sd/kit-ui' }, /may not deploy/],
    [{ GITHUB_REPOSITORY: 'singleton-sd/kit.ui' }, /may not deploy/],
    [{ PROJECT: 'x\nsingleton-sd/kit-ui ssd-kit-ui-storybook' }, /not a Pages project name/],
    [{ PROJECT: '' }, /not a Pages project name/],
    [{ GITHUB_REPOSITORY: 'a/b\nsingleton-sd/kit-ui' }, /not owner\/name/],
    [{ GITHUB_REPOSITORY: '' }, /not owner\/name/],
    ...['pull_request', 'pull_request_target', 'schedule', ''].map((GITHUB_EVENT_NAME) => [{ GITHUB_EVENT_NAME }, /Only a push or workflow_dispatch/]),
  ]) {
    const r = check({ ...kit, ...wrong });
    assert.equal(r.status, 1, JSON.stringify(wrong));
    assert.match(r.stdout, message);
  }
});

test('a passed runs_on only gets a notice (.github#463)', () => {
  const plan = (env) => spawnSync(process.execPath, [fileURLToPath(new URL('pages-deploy-app-plan.mjs', import.meta.url))], { encoding: 'utf8', env: { ...base, DRY_RUN: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', ...env } });
  const passed = plan({ RUNS_ON: '["other"]' });
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /^::notice::.*runs_on input has no effect/m);
  assert.doesNotMatch(plan({ RUNS_ON: '' }).stdout, /::notice::/);
});

test('the workflow chooses the runner, and checks the project before anything logs in (.github#463)', () => {
  const app = read('../.github/workflows/pages-deploy-app.yml');
  const runners = app.match(/^ {4}runs-on: .*$/gm);
  assert.equal(runners.length, 2);
  for (const line of runners) assert.doesNotMatch(line, /inputs\./);
  assert.equal(app.split('inputs.runs_on').length, 2, 'only the plan notice reads runs_on');
  const deploy = app.slice(app.indexOf('\n  deploy:\n'));
  const check = deploy.indexOf("        if: ${{ !inputs.dry_run }}\n        env:\n          PROJECT: ${{ matrix.project }}\n        run: bash .github-workflows-src/scripts/pages-deploy-app-check-project.sh\n");
  assert.ok(check > 0 && check < deploy.indexOf('actions/azure-oidc-login'));
  const claims = deploy.indexOf(
    "      - name: Print this job's OIDC claims\n        run: bash .github-workflows-src/scripts/pages-deploy-app-oidc-claims.sh\n",
  );
  assert.ok(claims > 0 && claims < deploy.indexOf('actions/azure-oidc-login'));
  const claimsStep = deploy.slice(claims, deploy.indexOf('\n      - name: Read the Cloudflare token'));
  assert.doesNotMatch(claimsStep, /^        if:/m);
  const logout = deploy.indexOf('\n      - name: Log out of Azure\n');
  assert.ok(logout > deploy.indexOf('actions/azure-oidc-login'));
  const logoutStep = deploy.slice(logout, deploy.indexOf('\n      - name: Deploy to Cloudflare Pages'));
  assert.match(
    logoutStep,
    /if: \$\{\{ always\(\) && !inputs\.dry_run && steps\.newest\.outputs\.newest != 'false' \}\}/,
  );
  // The project checked is the one deployed.
  const projects = deploy.match(/^ +PROJECT: .*$/gm).map((line) => line.trim());
  assert.ok(projects.length > 1);
  assert.deepEqual([...new Set(projects)], ['PROJECT: ${{ matrix.project }}']);
  assert.doesNotMatch(app, /^ *continue-on-error:/m);
  assert.match(deploy, /\{\{ needs\.plan\.outputs\.mode != 'skip' &&\n/);
  assert.match(deploy, /\(github\.event_name == 'push' \|\| github\.event_name == 'workflow_dispatch' \|\|\n {6}\(github\.event_name == 'pull_request' && inputs\.dry_run\)\) \}\}\n/);
  assert.doesNotMatch(read('../.github/workflows/lib-publish.yml').split('uses: ./.github/workflows/pages-deploy-app.yml')[1], /runs_on:/);
});

test('parseProjects validates names and refuses duplicates', () => {
  assert.deepEqual(parseProjects(' a=x \n\n b = y '), [
    { project: 'a', artifact: 'x' },
    { project: 'b', artifact: 'y' },
  ]);
  for (const [raw, re] of [
    ['', /empty/],
    ['a', /Invalid Pages project/],
    ['A=x', /Invalid Pages project/],
    ['-a=x', /Invalid Pages project/],
    [`${'a'.repeat(59)}=x`, /Invalid Pages project/],
    ['a=', /Invalid artifact/],
    ['a=x/y', /Invalid artifact/],
    ['a=x y', /Invalid artifact/],
    ['a=x\na=y', /twice/],
    [Array.from({ length: 11 }, (_, i) => `p${i}=x`).join('\n'), /at most 10/],
  ]) {
    assert.throws(() => parseProjects(raw), re, JSON.stringify(raw));
  }
  assert.throws(() => planDeploy({ ...base, PRODUCTION_BRANCH: 'a b' }), /production_branch/);
});
