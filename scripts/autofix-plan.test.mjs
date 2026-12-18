import assert from 'node:assert/strict';
import test from 'node:test';
import { AUTOFIX_SUBJECT, BOT_EMAIL, gate, loop } from './autofix-plan.mjs';

const sha = 'a'.repeat(40);
const pr = { EVENT: 'pull_request', REPO: 'o/r', PR_HEAD_REPO: 'o/r', PR_HEAD_SHA: sha, PR_HEAD_REF: 'feature/x', DRY_RUN: 'false' };

test('a same-repo pull request runs on the PR head', () => {
  assert.deepEqual(gate(pr), { run: true, reason: 'same-repo pull request', head_sha: sha, head_ref: 'feature/x' });
});

test('a fork pull request is skipped before any checkout', () => {
  assert.equal(gate({ ...pr, PR_HEAD_REPO: 'evil/r' }).run, false);
  assert.equal(gate({ ...pr, PR_HEAD_REPO: '' }).run, false);
  // dry_run does not turn a fork PR into a run.
  assert.equal(gate({ ...pr, PR_HEAD_REPO: 'evil/r', DRY_RUN: 'true' }).run, false);
});

test('other events are skipped unless dry_run', () => {
  for (const event of ['push', 'workflow_dispatch', 'pull_request_target', '']) {
    const g = gate({ EVENT: event, GITHUB_SHA: sha, DRY_RUN: 'false' });
    assert.equal(g.run, false, event);
    assert.match(g.reason, /pull_request only/, event);
  }
  const d = gate({ EVENT: 'push', GITHUB_SHA: sha, GITHUB_REF_NAME: 'main', DRY_RUN: 'true' });
  assert.deepEqual([d.run, d.head_sha, d.head_ref], [true, sha, 'main']);
  assert.equal(gate({ EVENT: 'push', GITHUB_SHA: sha, GITHUB_REF_NAME: 'a..b', DRY_RUN: 'true' }).head_ref, 'dry-run');
});

test('inputs are validated', () => {
  assert.throws(() => gate({ ...pr, DRY_RUN: 'yes' }), /dry_run/);
  assert.throws(() => gate({ ...pr, PR_HEAD_SHA: 'abc' }), /head SHA/);
  for (const ref of ['a..b', 'a//b', 'a@{1}', 'a b', '']) {
    assert.throws(() => gate({ ...pr, PR_HEAD_REF: ref }), /head branch/, ref);
  }
  for (const wd of ['../x', '/abs', 'a/../../b', 'a b', './app', 'a//b', 'app/', 'a/./b']) {
    assert.throws(() => gate({ ...pr, WORKING_DIRECTORY: wd }), /working_directory/, wd);
  }
  assert.equal(gate({ ...pr, WORKING_DIRECTORY: 'apps/api' }).run, true);
  assert.equal(gate({ ...pr, WORKING_DIRECTORY: '.' }).run, true);
  for (const ci of ['ci', '../ci.yml', 'a/ci.yml']) {
    assert.throws(() => gate({ ...pr, CI_WORKFLOW: ci }), /ci_workflow/, ci);
  }
  assert.equal(gate({ ...pr, CI_WORKFLOW: 'ci.yml' }).run, true);
});

test('the loop guard skips only an autofix commit by the bot', () => {
  assert.equal(loop({ HEAD_AUTHOR_EMAIL: BOT_EMAIL, HEAD_SUBJECT: AUTOFIX_SUBJECT }).run, false);
  assert.equal(loop({ HEAD_AUTHOR_EMAIL: 'dev@example.com', HEAD_SUBJECT: AUTOFIX_SUBJECT }).run, true);
  assert.equal(loop({ HEAD_AUTHOR_EMAIL: BOT_EMAIL, HEAD_SUBJECT: 'chore: bump' }).run, true);
});

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dispatch, hasWorkflowDispatch } from './autofix-plan.mjs';

test('hasWorkflowDispatch reads every on: form and ignores mentions elsewhere', () => {
  const yes = [
    'on: workflow_dispatch\n',
    'on: [push, workflow_dispatch]\n',
    "on: ['pull_request', \"workflow_dispatch\"]\n",
    'on: { workflow_dispatch: {}, push: {} }\n',
    '"on":\n  push:\n  workflow_dispatch:\n',
    'on:\n  pull_request:\n    types: [opened]\n  workflow_dispatch:\n    inputs:\n      x:\n        type: string\n',
    'on:\n  - push\n  - workflow_dispatch\n',
    'name: ci\non:\n  workflow_dispatch: # manual\njobs: {}\n',
  ];
  const no = [
    'on: push\n',
    'on:\n  pull_request:\n# workflow_dispatch:\njobs: {}\n',
    'on:\n  workflow_call:\n    inputs:\n      workflow_dispatch:\n        type: string\n',
    'on:\n  push:\njobs:\n  workflow_dispatch:\n    runs-on: x\n',
    'name: "workflow_dispatch"\non: [push]\n',
    'jobs: {}\n',
  ];
  for (const t of yes) assert.equal(hasWorkflowDispatch(t), true, t);
  for (const t of no) assert.equal(hasWorkflowDispatch(t), false, t);
});

test('the repo\'s own workflows: real trigger vs mention in comments', () => {
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '.github', 'workflows');
  assert.equal(hasWorkflowDispatch(readFileSync(path.join(root, 'self-release.yml'), 'utf8')), true);
  assert.equal(hasWorkflowDispatch(readFileSync(path.join(root, 'autofix.yml'), 'utf8')), false);
  assert.equal(hasWorkflowDispatch(readFileSync(path.join(root, 'self-ci.yml'), 'utf8')), false);
});

test('dispatch and loop skip when ci_workflow lacks workflow_dispatch or is missing', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'autofix-ci-'));
  const ok = path.join(dir, 'ok.yml');
  const bad = path.join(dir, 'bad.yml');
  writeFileSync(ok, 'on:\n  pull_request:\n  workflow_dispatch:\n');
  writeFileSync(bad, 'on:\n  pull_request:\n');
  assert.equal(dispatch({ CI_WORKFLOW_PATH: ok }).run, true);
  assert.match(dispatch({ CI_WORKFLOW_PATH: bad }).reason, /no workflow_dispatch trigger/);
  assert.match(dispatch({ CI_WORKFLOW_PATH: path.join(dir, 'gone.yml') }).reason, /not on this branch/);
  assert.equal(dispatch({}).run, true);
  assert.equal(loop({ HEAD_AUTHOR_EMAIL: 'dev@example.com', HEAD_SUBJECT: 'x', CI_WORKFLOW_PATH: bad }).run, false);
  assert.equal(loop({ HEAD_AUTHOR_EMAIL: 'dev@example.com', HEAD_SUBJECT: 'x', CI_WORKFLOW_PATH: ok }).run, true);
});
