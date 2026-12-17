import assert from 'node:assert/strict';
import test from 'node:test';
import { parseProjects, planDeploy } from './pages-deploy-app-plan.mjs';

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

test('a same-repo pull request deploys a preview only, never production', () => {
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
    ['pull_request_target', 'refs/heads/main'],
    ['schedule', 'refs/heads/main'],
    ['', ''],
  ]) {
    assert.throws(() => planDeploy({ ...base, GITHUB_EVENT_NAME: event, GITHUB_REF: ref }), /deploys production only/, `${event} ${ref}`);
  }
  const d = planDeploy({ ...base, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/feature', DRY_RUN: 'true' });
  assert.equal(d.mode, 'preview');
  assert.equal(d.branch, 'dry-run');
  assert.throws(() => planDeploy({ ...base, DRY_RUN: 'yes' }), /dry_run/);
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
