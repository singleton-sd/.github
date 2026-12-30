import assert from 'node:assert/strict';
import test from 'node:test';
import { AUTOFIX_SUBJECT, BOT_EMAIL, gate, loop } from './autofix-plan.mjs';

const sha = 'a'.repeat(40);
const pr = { EVENT: 'pull_request', REPO: 'o/r', PR_HEAD_REPO: 'o/r', PR_HEAD_SHA: sha, PR_HEAD_REF: 'feature/x', PR_NUMBER: '41', DEFAULT_BRANCH: 'main', DRY_RUN: 'false' };

test('a same-repo pull request runs on the PR head', () => {
  assert.deepEqual(gate(pr), { run: true, reason: 'same-repo pull request', head_sha: sha, head_ref: 'feature/x', pr_number: '41' });
});

test('a fork pull request is skipped before any checkout', () => {
  assert.equal(gate({ ...pr, PR_HEAD_REPO: 'evil/r' }).run, false);
  assert.equal(gate({ ...pr, PR_HEAD_REPO: '' }).run, false);
  // dry_run does not turn a fork PR into a run.
  assert.equal(gate({ ...pr, PR_HEAD_REPO: 'evil/r', DRY_RUN: 'true' }).run, false);
  assert.equal(gate({ ...pr, PR_HEAD_REPO: 'evil/r' }).pr_number, '');
});

test('the PR number is validated and passed on (#55)', () => {
  for (const n of ['', '0', '07', '-1', '4 1', '41;id', '12345678901']) {
    assert.throws(() => gate({ ...pr, PR_NUMBER: n }), /pull_request number/, n);
  }
  assert.equal(gate({ ...pr, PR_NUMBER: '1' }).pr_number, '1');
  // Not a pull_request: no number, even on a dry run.
  assert.equal(gate({ EVENT: 'push', GITHUB_SHA: sha, DRY_RUN: 'true', PR_NUMBER: '41' }).pr_number, '');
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

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dispatch, hasDispatchInput, hasWorkflowDispatch } from './autofix-plan.mjs';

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

test('hasDispatchInput finds a pr_number workflow_dispatch input only there (#55)', () => {
  const yes = [
    'on:\n  pull_request:\n  workflow_dispatch:\n    inputs:\n      pr_number:\n        type: string\n',
    'on:\n  workflow_dispatch:\n    inputs:\n      other:\n        type: string\n      "pr_number": # #55\n        type: string\njobs: {}\n',
    '"on":\n    workflow_dispatch:\n        inputs:\n            pr_number:\n                required: false\n',
  ];
  const no = [
    'on:\n  pull_request:\n  workflow_dispatch:\n',
    'on:\n  workflow_dispatch:\n    inputs:\n      other:\n        description: pr_number\n',
    'on:\n  workflow_dispatch:\n    inputs:\n      other:\n        pr_number: x\n',
    'on:\n  workflow_call:\n    inputs:\n      pr_number:\n        type: string\n  workflow_dispatch:\n',
    'on:\n  workflow_dispatch:\n#   inputs:\n#     pr_number:\njobs: {}\n',
    'on:\n  workflow_dispatch:\njobs:\n  inputs:\n    pr_number:\n',
    'on: workflow_dispatch\n',
    'on: { workflow_dispatch: { inputs: { pr_number: {} } } }\n',
  ];
  for (const t of yes) assert.equal(hasDispatchInput(t, 'pr_number'), true, t);
  for (const t of no) assert.equal(hasDispatchInput(t, 'pr_number'), false, t);
});

test('dispatch reports pr_input, so only a caller that declares it gets the input (#55)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'autofix-pr-'));
  const withInput = path.join(dir, 'with.yml');
  const without = path.join(dir, 'without.yml');
  writeFileSync(withInput, 'on:\n  pull_request:\n  workflow_dispatch:\n    inputs:\n      pr_number:\n        type: string\n');
  writeFileSync(without, 'on:\n  pull_request:\n  workflow_dispatch:\n');
  assert.deepEqual([dispatch({ CI_WORKFLOW_PATH: withInput }).run, dispatch({ CI_WORKFLOW_PATH: withInput }).pr_input], [true, true]);
  const d = dispatch({ CI_WORKFLOW_PATH: without });
  assert.deepEqual([d.run, d.pr_input], [true, false]);
  assert.match(d.reason, /no pr_number input/);
  assert.equal(dispatch({}).pr_input, false);
  assert.equal(dispatch({ CI_WORKFLOW_PATH: path.join(dir, 'gone.yml') }).pr_input, false);
  assert.equal(loop({ HEAD_AUTHOR_EMAIL: 'dev@example.com', HEAD_SUBJECT: 'x', CI_WORKFLOW_PATH: withInput }).pr_input, true);
});

// .github#154: the App key and token stay in the push job, away from caller code.
const WORKFLOW = readFileSync(new URL('../.github/workflows/autofix.yml', import.meta.url), 'utf8').replace(/^ *#.*\n/gm, '');
const JOBS = WORKFLOW.slice(WORKFLOW.indexOf('\njobs:\n'));
const FIX = JOBS.slice(0, JOBS.indexOf('\n  push:\n'));
const STEPS = JOBS.slice(JOBS.indexOf('\n  push:\n')).split(/\n {6}- (?=name: )/).slice(1);
const step = (name) => STEPS.findIndex((text) => text.startsWith(`name: ${name}\n`));

test('the job that runs caller code never sees the App key (.github#154)', () => {
  assert.match(FIX, /\n {2}fix:\n/);
  assert.doesNotMatch(FIX, /autofix_app|AUTOFIX_APP|app-token/i);
  assert.doesNotMatch(FIX, /contents: write|toJSON\(secrets\)/);
  assert.doesNotMatch(JOBS, /toJSON\(|secrets: inherit/);
});

test('the push job makes the App token right before the push, and only the push gets it (.github#154)', () => {
  const token = step('Make the singleton-autofix App token');
  assert.equal(step('Push'), token + 1);
  assert.ok(step('Apply, check and commit') < token && step('Dispatch check') < token);
  // The key itself goes to the action only; other steps see whether it is set.
  for (const [i, text] of STEPS.entries()) {
    const uses = text.match(/secrets(?:\.|\[')autofix_app_private_key(?! [!=]= '')/g) ?? [];
    assert.equal(uses.length, i === token ? 1 : 0, text.split('\n')[0]);
    assert.equal(text.includes('steps.app-token.outputs.token'), i === step('Push'), text.split('\n')[0]);
  }
  assert.match(STEPS[token], /\n {8}uses: actions\/create-github-app-token@[0-9a-f]{40} /);
  assert.match(STEPS[token], /\n {10}repositories: \$\{\{ steps\.repo\.outputs\.name \}\}\n/);
  assert.deepEqual(STEPS[token].match(/permission-[a-z-]+: \w+/g), ['permission-contents: write']);
  assert.doesNotMatch(STEPS[token], /skip-token-revoke|continue-on-error/);
  // No step of this job installs or runs anything of the caller.
  assert.doesNotMatch(STEPS.join('\n'), /pnpm|npm |npx|setup-pnpm-node|fix_commands/);
});

test('with the App key the push dispatches nothing, without it GITHUB_TOKEN pushes and dispatches (.github#154)', () => {
  assert.match(STEPS[step('Push')], /TOKEN: \$\{\{ steps\.repo\.outputs\.app == 'false' && github\.token \|\| steps\.app-token\.outputs\.token \}\}/);
  assert.match(STEPS[step('Start CI on the new head')], /if: \$\{\{ steps\.push\.outputs\.pushed == 'true' && steps\.repo\.outputs\.app == 'false' && inputs\.ci_workflow != '' \}\}/);
  assert.match(STEPS[step('Dispatch check')], /CI_WORKFLOW: \$\{\{ secrets\.autofix_app_private_key == '' && inputs\.ci_workflow \|\| '' \}\}/);
  // An empty ci_workflow, as callers with the key pass it, never stops the run.
  assert.equal(loop({ HEAD_AUTHOR_EMAIL: 'dev@example.com', HEAD_SUBJECT: 'x' }).run, true);
});

test('each step of the push runs only in its own case, so a caller without the key never reaches the App step (.github#154)', () => {
  const cond = (name) => /\n {8}if: (.*)\n/.exec(STEPS[step(name)])?.[1];
  const checked = "${{ steps.dispatch-check.outputs.run == 'true' }}";
  assert.equal(cond('Repository name for the App token'), checked);
  assert.equal(cond('Push'), checked);
  assert.equal(cond('Make the singleton-autofix App token'), "${{ steps.repo.outputs.app == 'true' }}");
  const repo = STEPS[step('Repository name for the App token')];
  assert.ok(repo.includes("HAS_KEY: ${{ secrets.autofix_app_private_key != '' }}\n"));
  assert.ok(repo.includes('APP_ID: ${{ vars.AUTOFIX_APP_ID }}\n'));
  assert.ok(repo.includes('CI_WORKFLOW: ${{ inputs.ci_workflow }}\n'));
});

test('autofix never pushes to the default branch (.github#154)', () => {
  const main = gate({ ...pr, PR_HEAD_REF: 'main' });
  assert.deepEqual([main.run, main.head_ref, main.head_sha], [false, '', '']);
  assert.match(main.reason, /default branch/);
  assert.equal(gate({ ...pr, PR_HEAD_REF: 'main', DEFAULT_BRANCH: 'trunk' }).run, true);
  // A dry run pushes nothing, so it still runs.
  assert.equal(gate({ ...pr, PR_HEAD_REF: 'main', DRY_RUN: 'true' }).run, true);
  assert.throws(() => gate({ ...pr, DEFAULT_BRANCH: '' }), /DEFAULT_BRANCH/);
  assert.ok(FIX.includes('DEFAULT_BRANCH: ${{ github.event.repository.default_branch }}\n'));
});

test('the push job takes its target from the event, not from the job that ran PR code (.github#154)', () => {
  const push = JOBS.slice(JOBS.indexOf('\n  push:\n'));
  assert.deepEqual(push.match(/needs\.fix\.outputs\.\w+/g), ['needs.fix.outputs.changed', 'needs.fix.outputs.artifact']);
  const guard = push.slice(push.indexOf('    if: >-\n'), push.indexOf('    runs-on:')).replace(/\s+/g, ' ');
  assert.equal(guard.trim(), "if: >- ${{ needs.fix.outputs.changed == 'true' && !inputs.dry_run && github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && github.event.pull_request.head.ref != github.event.repository.default_branch }}");
  for (const name of ['Apply, check and commit', 'Push', 'Start CI on the new head']) assert.ok(STEPS[step(name)].includes('HEAD_REF: ${{ github.event.pull_request.head.ref }}\n'), name);
  assert.ok(STEPS[step('Check out the PR head')].includes('ref: ${{ github.event.pull_request.head.sha }}\n'));
});

test('the run that the App push starts finds its own commit and stops (.github#154)', () => {
  const commit = STEPS[step('Apply, check and commit')];
  const name = (key) => new RegExp(`-c user\\.${key}='([^']+)'`).exec(commit)[1];
  assert.equal(loop({ HEAD_AUTHOR_EMAIL: name('email'), HEAD_SUBJECT: /-m '([^']+)'/.exec(commit)[1] }).run, false);
  // And the steps that make a commit wait for that answer.
  for (const name of ['Run fix commands', 'Build the patch']) {
    const text = FIX.slice(FIX.indexOf(`- name: ${name}\n`)).split(/\n {6}- /)[0];
    assert.ok(text.includes("\n        if: ${{ steps.loop.outputs.run == 'true' }}\n"), name);
  }
});

test('the App step needs a numeric AUTOFIX_APP_ID when the key is passed (.github#154)', () => {
  const text = STEPS[step('Repository name for the App token')];
  const script = text.slice(text.indexOf('run: |\n') + 7).replace(/^ {10}/gm, '');
  const dir = mkdtempSync(path.join(tmpdir(), 'autofix-app-'));
  const run = (env) => {
    const out = path.join(dir, 'out');
    writeFileSync(out, '');
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_REPOSITORY: 'o/repo', GITHUB_OUTPUT: out, ...env } });
    return [r.status, readFileSync(out, 'utf8')];
  };
  assert.deepEqual(run({ HAS_KEY: 'true', APP_ID: '6463749', CI_WORKFLOW: '' }), [0, 'name=repo\napp=true\n']);
  assert.deepEqual(run({ HAS_KEY: 'false', APP_ID: '', CI_WORKFLOW: 'ci.yml' }), [0, 'name=repo\napp=false\n']);
  // No key and nothing to dispatch: the new head would get no checks.
  assert.deepEqual(run({ HAS_KEY: 'false', APP_ID: '6463749', CI_WORKFLOW: '' }), [1, '']);
  for (const APP_ID of ['', 'abc', '1 2', '1\n2']) assert.deepEqual(run({ HAS_KEY: 'true', APP_ID, CI_WORKFLOW: '' }), [1, '']);
  rmSync(dir, { recursive: true });
});
