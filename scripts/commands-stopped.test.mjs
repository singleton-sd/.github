// Tests for scripts/commands-stopped.mjs (.github#387).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runStopped } from './commands-stopped.mjs';
import { runnerCommands } from './workflow-command.mjs';

const SCRIPT = fileURLToPath(new URL('./commands-stopped.mjs', import.meta.url));
// A child that prints commands on both streams, in the forms the runner
// reads: at a line start, after a lone CR, and the legacy ##[ form.
const NOISY = [
  "process.stdout.write('::warning::out\\n');",
  "process.stderr.write('npm warn ##[warning]legacy\\n');",
  "process.stderr.write('x\\r::error::cr\\n');",
  'process.exit(Number(process.argv[1]));',
].join('');

const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

test("the command's output on both streams is read as no workflow command", () => {
  const r = run(process.execPath, '-e', NOISY, '0');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '', 'stderr goes to stdout, between the stop and resume lines');
  assert.deepEqual(runnerCommands(r.stdout), ['stop-commands', 'resume']);
  assert.match(r.stdout, /^::stop-commands::([0-9a-f]{32})\n[\s\S]*\n\n::\1::\n$/);
  // Without the wrapper the same child would run three commands.
  const raw = spawnSync(process.execPath, ['-e', NOISY, '0'], { encoding: 'utf8' });
  assert.deepEqual(runnerCommands(raw.stdout + raw.stderr), ['warning', 'warning', 'error']);
});

test("the command's exit status is kept, and commands resume after a failure", () => {
  const r = run(process.execPath, '-e', NOISY, '3');
  assert.equal(r.status, 3);
  assert.deepEqual(runnerCommands(r.stdout), ['stop-commands', 'resume']);
});

test('output without a final newline still lets commands resume', () => {
  const r = run(process.execPath, '-e', "process.stdout.write('abc')");
  assert.equal(r.status, 0);
  assert.deepEqual(runnerCommands(r.stdout), ['stop-commands', 'resume']);
});

test('COMMANDS_STOPPED_RAN gets the status once the command has run', () => {
  const ran = join(mkdtempSync(join(tmpdir(), 'cs-ran-')), 'ran');
  const r = spawnSync(process.execPath, [SCRIPT, process.execPath, '-e', 'process.exit(4)'], {
    encoding: 'utf8',
    env: { ...process.env, COMMANDS_STOPPED_RAN: ran },
  });
  assert.equal(r.status, 4);
  assert.equal(readFileSync(ran, 'utf8'), '4\n');
});

test('a fresh token each run', () => {
  const token = (out) => /^::stop-commands::(\S+)/.exec(out)[1];
  assert.notEqual(token(run('true').stdout), token(run('true').stdout));
});

test('a missing command or no command is one encoded error, after resume', () => {
  const r = run('no-such-command-387');
  assert.equal(r.status, 1);
  assert.deepEqual(runnerCommands(r.stdout), ['stop-commands', 'resume']);
  assert.deepEqual(runnerCommands(r.stderr), ['error']);
  const none = run();
  assert.equal(none.status, 1);
  assert.match(none.stderr, /^::error::usage: commands-stopped\.mjs/);
  assert.equal(none.stdout, '');
});

test('runStopped: a command killed by a signal is a failure', () => {
  const lines = [];
  const status = runStopped(['x'], { write: (line) => lines.push(line), spawn: () => ({ status: null, signal: 'SIGKILL' }) });
  assert.equal(status, 1);
  assert.deepEqual(lines.slice(1), ['\n', `::${lines[0].slice('::stop-commands::'.length, -1)}::\n`]);
});
