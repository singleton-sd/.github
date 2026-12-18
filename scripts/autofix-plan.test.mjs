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
