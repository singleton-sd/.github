// .github#246, #247: classify.mjs and run.mjs encode inputs in their
// ::error:: lines (% as %25, CR as %0D, LF as %0A).
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const BAD = 'x\r\n::stop-commands::y%';
const ENCODED = 'x%0D%0A::stop-commands::y%25';
const HERE = new URL('..', import.meta.url).pathname;

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'wf-cmd-'));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  git('init', '--quiet', '--initial-branch=main');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'chore: init');
  return dir;
}

function run(script, args, env, cwd) {
  const r = spawnSync(process.execPath, [join(HERE, script), ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
  });
  return { status: r.status, lines: (r.stdout + r.stderr).split(/\r\n|\r|\n/).filter(Boolean) };
}

test('classify.mjs notes: VERSION in the error', () => {
  const r = run('classify.mjs', ['notes'], { VERSION: BAD }, repo());
  assert.equal(r.status, 1);
  assert.deepEqual(r.lines, [`::error::VERSION '${ENCODED}' is not X.Y.Z.`]);
});

test('run.mjs: tag_prefix in the error', () => {
  const r = run('run.mjs', [], { CALLER_DIR: repo(), TAG_PREFIX: BAD }, HERE);
  assert.equal(r.status, 1);
  assert.deepEqual(r.lines, [`::error::Invalid tag_prefix '${ENCODED}': use 'v' or '<name>-v'.`]);
});

test('run.mjs: a milestone title is printable in its log line (.github#247)', () => {
  const r = run('run.mjs', [], { CALLER_DIR: repo(), MILESTONE_TITLE: BAD }, HERE);
  assert.equal(r.status, 0, r.lines.join('\n'));
  assert.ok(!r.lines.some((l) => l.trimStart().startsWith('::stop-commands::')), r.lines.join('\n'));
  assert.equal(r.lines[0], 'Milestone "x\\u000d\\u000a::stop-commands::y%" does not start with v<version>: not a release milestone, nothing to do.');
});
