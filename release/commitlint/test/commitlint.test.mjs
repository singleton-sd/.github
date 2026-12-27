// The shared commit rules accept the types that pick a release and reject
// everything else (.github#101).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const lint = (message) =>
  spawnSync(process.execPath, ['node_modules/@commitlint/cli/cli.js', '--config', 'commitlint.config.mjs'], {
    cwd: ROOT,
    input: message,
    encoding: 'utf8',
  }).status;

const PASS = [
  'fix(api): handle null',
  'feat: Add LeaseMate support',
  'feat!: drop the old API',
  'perf: cache the plan',
  'chore(release): v1.2.3 [skip ci]',
  'chore(deps): bump the singleton-sd group across 1 directory with 3 updates',
  "Merge branch 'main' into feature/x",
  'Merge pull request #81 from singleton-sd/claude/x',
  'fix: x\n\nWhy it matters.\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nClaude-Session: https://claude.ai/code/session_x',
  `chore(deps): bump x\n\n${'https://example.invalid/'.repeat(10)}`,
];
const FAIL = ['update stuff', 'Fix: capitalised type', 'feature: not a type', 'fix:no space', 'wip: later'];

// .github#259: a revert passes only in the form release-version.yml releases
// as a patch; commitlint's default "Revert ..." ignore is off.
const SHA = '1234567abcdef1234567abcdef1234567abcdef0';
PASS.push(
  `Revert "fix: x"\n\nThis reverts commit ${SHA}.`,
  `Revert "feat(api): add y"\n\nThis reverts commit ${SHA.slice(0, 7)}.\n\nWhy it went.`,
  'revert: fix: x',
  '1.2.3',
  'fixup! fix: x',
  'Reapply "feat: x"',
);
FAIL.push(
  'Revert "fix: x"',
  'revert crash fix',
  `Revert "fix: x"\n\nThis reverts commit .`,
  `Revert "Merge pull request #3 from o/x"\n\nThis reverts commit ${SHA}, reversing\nchanges made to 89abcdef.`,
);

test('a bad revert says why, in the revert-released rule', () => {
  const out = spawnSync(process.execPath, ['node_modules/@commitlint/cli/cli.js', '--config', 'commitlint.config.mjs'], {
    cwd: ROOT,
    input: 'Revert "fix: x"',
    encoding: 'utf8',
  }).stdout;
  assert.match(out, /\[revert-released\]/);
});

const lintTitle = (message) =>
  spawnSync(process.execPath, ['node_modules/@commitlint/cli/cli.js', '--config', 'commitlint.title.config.mjs'], {
    cwd: ROOT,
    input: message,
    encoding: 'utf8',
  }).status;

test('titles ignore nothing: merge, fixup and GitHub revert forms fail', () => {
  for (const title of ["Merge branch 'main' into x", 'fixup! fix: x', 'Revert "fix: x"', '1.2.3']) {
    assert.notEqual(lintTitle(title), 0, title);
  }
  assert.equal(lintTitle('fix: update lockup'), 0);
});

for (const message of PASS) test(`accepts: ${message.split('\n')[0]}`, () => assert.equal(lint(message), 0));
for (const message of FAIL) test(`rejects: ${message}`, () => assert.notEqual(lint(message), 0));
