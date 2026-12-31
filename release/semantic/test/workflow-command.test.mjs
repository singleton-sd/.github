// .github#246, #247: classify.mjs and run.mjs encode inputs in their
// ::error:: lines (% as %25, CR as %0D, LF as %0A).
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { tempFolder } from './temp-folder.mjs';

const BAD = 'x\r\n::stop-commands::y%';
const ENCODED = 'x%0D%0A::stop-commands::y%25';
const HERE = new URL('..', import.meta.url).pathname;

function repo() {
  const dir = tempFolder('wf-cmd-');
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  git('init', '--quiet', '--initial-branch=main');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'chore: init');
  return dir;
}

function run(script, args, env, cwd) {
  const r = spawnSync(process.execPath, [join(HERE, script), ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tempFolder('wf-tmp-'), ...env },
  });
  const split = (text) => text.split(/\r\n|\r|\n/).filter(Boolean);
  return { status: r.status, lines: split(r.stdout + r.stderr), stdout: split(r.stdout) };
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

// A failing run with about 360 KB of output (more than the pipe holds), read
// only after 2 seconds, and a timer that never ends, as a connection left
// open would.
test('run.mjs: a failing run writes all its output, then ends (.github#502)', async () => {
  const child = spawn(
    process.execPath,
    ['--import', 'data:text/javascript,setInterval(() => {}, 1000)', join(HERE, 'run.mjs')],
    {
      cwd: HERE,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tempFolder('wf-tmp-'), CALLER_DIR: repo(), TAG_PREFIX: '%'.repeat(120_000) },
      stdio: ['ignore', 'pipe', 'inherit'],
      timeout: 60_000,
    },
  );
  const closed = once(child, 'close');
  await setTimeout(2000);
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    out += chunk;
  });
  assert.deepEqual(await closed, [1, null]);
  assert.equal(out.length, `::error::Invalid tag_prefix '': use 'v' or '<name>-v'.\n`.length + 360_000);
  assert.ok(out.endsWith("%25': use 'v' or '<name>-v'.\n"), out.slice(-100));
});

test('run.mjs: a milestone title is printable in its log line (.github#247)', () => {
  const r = run('run.mjs', [], { CALLER_DIR: repo(), MILESTONE_TITLE: BAD }, HERE);
  assert.equal(r.status, 0, r.lines.join('\n'));
  assert.ok(!r.lines.some((l) => l.trimStart().startsWith('::stop-commands::')), r.lines.join('\n'));
  assert.equal(r.lines[0], 'Milestone "x\\u000d\\u000a::stop-commands::y%" does not start with v<version>: not a release milestone, nothing to do.');
});

// .github#247: commit text that semantic-release logs, and the notes that
// classify.mjs echoes, are printed with workflow commands stopped.
const EVIL = ['::stop-commands::evil', '::add-mask::secret'];
const BODY = `\n\n${EVIL.join('\n')}`;

function repoWith(message) {
  const dir = repo();
  writeFileSync(join(dir, 'package.json'), '{"name":"f","version":"0.0.0","private":true}\n');
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--quiet', '-m', message);
  return dir;
}

/** The commit lines sit between ::stop-commands::<token> and ::<token>::; returns the token. */
function assertGuarded(lines, message) {
  const open = lines.findIndex((l) => /^::stop-commands::[0-9a-f]{32}$/.test(l));
  assert.ok(open >= 0, lines.join('\n'));
  const token = lines[open].slice('::stop-commands::'.length);
  const close = lines.indexOf(`::${token}::`);
  for (const line of EVIL) {
    const at = lines.indexOf(line);
    assert.ok(open < at && at < close, `${line} is not inside the guard:\n${lines.join('\n')}`);
  }
  assert.ok(!message.includes(token));
  return token;
}

test('run.mjs: semantic-release runs with commands stopped around commit text', () => {
  const message = `fix: thing${BODY}`;
  const env = { MODE: 'local', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
  const tokens = [repoWith(message), repoWith(message)].map((dir) => {
    const r = run('run.mjs', [], { ...env, CALLER_DIR: dir }, HERE);
    assert.equal(r.status, 0, r.lines.join('\n'));
    // semantic-release's stderr goes to stdout too: the guard holds it all.
    const token = assertGuarded(r.stdout, message);
    // The outputs come after the guard closes.
    assert.ok(r.stdout.indexOf('released=true') > r.stdout.indexOf(`::${token}::`));
    return token;
  });
  assert.notEqual(tokens[0], tokens[1], 'a fresh token each run');
});

test('run.mjs: the guard closes before the ::error:: line when semantic-release fails', () => {
  const message = `feat!: thing${BODY}`;
  const r = run('run.mjs', [], { MODE: 'local', CALLER_DIR: repoWith(message) }, HERE);
  assert.equal(r.status, 1);
  // One stream (stdout), so the runner reads the ::error:: after the resume line.
  const token = assertGuarded(r.stdout, message);
  const error = r.stdout.findIndex((l) => l.startsWith('::error::'));
  assert.ok(error > r.stdout.indexOf(`::${token}::`), r.lines.join('\n'));
});

test('classify.mjs notes: the notes are echoed with commands stopped', () => {
  const message = `feat: thing\n\nBREAKING CHANGE: gone\n${EVIL.join('\n')}`;
  const r = run('classify.mjs', ['notes'], { VERSION: '1.0.0', REPOSITORY_URL: 'https://github.com/o/r' }, repoWith(message));
  assert.equal(r.status, 0, r.lines.join('\n'));
  assertGuarded(r.stdout, message);
});
