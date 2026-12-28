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

// .github#259: a revert passes only in git's own form, which the release
// analyzer cancels against the reverted commit: header Revert "<header>"
// ending at the quote, and the full SHA. commitlint's default "Revert ..."
// ignore is off.
const SHA = '1234567abcdef1234567abcdef1234567abcdef0';
const MERGE_REVERT = `Revert "Merge pull request #3 from o/x"\n\nThis reverts commit ${SHA}, reversing\nchanges made to ${SHA}.`;
const TYPED_REVERT = `revert: back out drop x\n\nThis reverts commit ${SHA}.`;
PASS.push(
  `Revert "fix: x"\n\nThis reverts commit ${SHA}.`,
  `Revert "feat(api): add y"\n\nThis reverts commit ${SHA}.\n\nWhy it went.`,
  `Revert "fix: x"\r\n\r\nThis reverts commit ${SHA}.`,
  // Passes with a warning (Pato, 27 Dec 2026): see the tests below.
  MERGE_REVERT,
  `Revert "Merge pull request #3 from o/x"\n\nWhy.\n\nThis reverts commit ${SHA}, reversing\nchanges made to ${SHA}.`,
  TYPED_REVERT,
  'revert: fix: x',
  '1.2.3',
  'chore(release): 1.2.3 (skip ci)',
  'fixup! fix: x',
  'Reapply "feat: x"',
);
FAIL.push(
  'Revert "fix: x"',
  'revert crash fix',
  `Revert "fix: x"\n\nThis reverts commit .`,
  // A short SHA, and the " (#N)" a squash merge adds: the analyzer matches
  // neither against the reverted commit.
  `Revert "fix: x"\n\nThis reverts commit ${SHA.slice(0, 7)}.`,
  `Revert "fix: x" (#5)\n\nThis reverts commit ${SHA}.`,
  `Revert "Merge pull request #3 from o/x"\n\nThis reverts commit ${SHA}, reversing\nchanges made to 89abcdef.`,
  // The version ignore takes only skip-ci tags, as commitlint's default does.
  '1.2.3 (hot fix)',
  // Text before the SHA line becomes part of the header the analyzer reads.
  `Revert "feat(api): add y"\n\nWhy it went.\n\nThis reverts commit ${SHA}.`,
  // The analyzer reads only a bare "revert:" as a revert.
  `revert(api): feat(api): add y\n\nThis reverts commit ${SHA}.`,
  `revert!: feat: add y\n\nThis reverts commit ${SHA}.`,
);

// CI forces colour (FORCE_COLOR), so the report's ANSI codes are removed.
const report = (message) => {
  const run = spawnSync(process.execPath, ['node_modules/@commitlint/cli/cli.js', '--config', 'commitlint.config.mjs'], {
    cwd: ROOT,
    input: message,
    encoding: 'utf8',
  });
  return { ...run, stdout: run.stdout.replace(/\x1b\[[0-9;]*m/g, '') };
};

test('a merge revert passes with a warning that links the back-out section, not an error', () => {
  const run = report(MERGE_REVERT);
  assert.equal(run.status, 0, run.stdout);
  assert.match(run.stdout, /⚠ +this reverts a merge commit[^\n]*backing-out-a-breaking-change[^\n]*\[revert-merge\]/);
  assert.match(run.stdout, /0 problems, 1 warnings/);
});

test('a merge revert of a long branch passes; other long headers still fail', () => {
  const long = `Revert "Merge pull request #301 from singleton-sd/dependabot/npm_and_yarn/release/commitlint/commitlint/cli-21.4.0"`;
  assert.equal(report(`${long}\n\nThis reverts commit ${SHA}, reversing\nchanges made to ${SHA}.`).status, 0);
  const run = report(`fix: ${'x'.repeat(96)}`);
  assert.notEqual(run.status, 0);
  assert.match(run.stdout, /header must not be longer than 100 characters, current length is 101 \[header-length\]/);
  assert.equal(report(`fix: ${'x'.repeat(95)}`).status, 0);
});

test('a typed revert with a SHA line passes with a warning', () => {
  const run = report(TYPED_REVERT);
  assert.equal(run.status, 0, run.stdout);
  assert.match(run.stdout, /\[revert-typed\]/);
  assert.match(run.stdout, /0 problems, 1 warnings/);
});

// .github#351: the analyzer's revertPattern ignores case and allows space
// before the SHA line, so these forms warn too.
test('a typed revert with a lowercase or indented SHA line warns too', () => {
  for (const line of [`this reverts commit ${SHA}.`, `  This reverts commit ${SHA}.`]) {
    const run = report(`revert: back out drop x\n\n${line}`);
    assert.equal(run.status, 0, run.stdout);
    assert.match(run.stdout, /\[revert-typed\]/, line);
  }
});

test('a typed revert with a short SHA or text before the SHA line still warns', () => {
  for (const message of [
    `revert: feat: x\n\nThis reverts commit ${SHA.slice(0, 7)}.`,
    `revert: feat: x\n\nWhy.\n\nThis reverts commit ${SHA}.`,
  ]) {
    const run = report(message);
    assert.equal(run.status, 0, run.stdout);
    assert.match(run.stdout, /\[revert-typed\]/, message);
  }
});

test('git revert of a commit passes with no warning', () => {
  const run = report(`Revert "fix: x"\n\nThis reverts commit ${SHA}.`);
  assert.equal(run.status, 0, run.stdout);
  assert.doesNotMatch(run.stdout, /warning/);
});

test('a bad revert says why, in the revert-released rule', () => {
  const out = spawnSync(process.execPath, ['node_modules/@commitlint/cli/cli.js', '--config', 'commitlint.config.mjs'], {
    cwd: ROOT,
    input: 'Revert "fix: x"',
    encoding: 'utf8',
  }).stdout;
  assert.match(out, /\[revert-released\]/);
});

// .github#348: a gpg: first line leaves a null header; the rules must
// report it, not throw on header.length.
test('a null header fails with a rule message, not a TypeError', () => {
  const run = report('gpg: x (#5)\n\nfix: y');
  assert.equal(run.status, 1, run.stdout);
  assert.doesNotMatch(run.stderr, /TypeError/, run.stderr);
  assert.match(run.stdout, /\[type-required\]/);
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
