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

for (const message of PASS) test(`accepts: ${message.split('\n')[0]}`, () => assert.equal(lint(message), 0));
for (const message of FAIL) test(`rejects: ${message}`, () => assert.notEqual(lint(message), 0));
