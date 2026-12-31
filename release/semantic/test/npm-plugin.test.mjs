// The local stand-in for @semantic-release/npm (.github#472).
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { prepare, verifyConditions } from '../npm-plugin/index.mjs';

const HERE = fileURLToPath(new URL('..', import.meta.url));
const LOCK = JSON.parse(readFileSync(join(HERE, 'package-lock.json'), 'utf8'));

function folder(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'npm-plugin-'));
  t.after(() => rmSync(dir, { recursive: true }));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}
const context = (cwd, version = '1.2.3', env = process.env) => ({
  cwd,
  env: { ...env, npm_config_ignore_scripts: 'true' },
  stdout: new PassThrough().resume(),
  stderr: new PassThrough().resume(),
  logger: { log() {} },
  nextRelease: { version },
});
const config = { npmPublish: false, pkgRoot: '.' };

test('the lockfile has no npm, and semantic-release gets the stand-in', () => {
  const names = Object.keys(LOCK.packages);
  assert.deepEqual(names.filter((n) => /(^|\/)node_modules\/(npm|tar)(\/|$)/.test(n)), []);
  // One entry: no nested copy of the original below semantic-release.
  assert.deepEqual(names.filter((n) => n.endsWith('node_modules/@semantic-release/npm')), ['node_modules/@semantic-release/npm']);
  assert.deepEqual(LOCK.packages['node_modules/@semantic-release/npm'], { resolved: 'npm-plugin', link: true });
  assert.equal(realpathSync(join(HERE, 'node_modules/@semantic-release/npm')), realpathSync(join(HERE, 'npm-plugin')));
});

test('prepare writes the version to package.json and the lockfile of pkgRoot only', async (t) => {
  const pkg = (name) => `${JSON.stringify({ name, version: '1.0.0', scripts: { version: 'exit 1' } }, null, 2)}\n`;
  const lock = `${JSON.stringify({ name: 'web', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'web', version: '1.0.0' } } }, null, 2)}\n`;
  const dir = folder(t, { 'package.json': pkg('root'), 'packages/web/package.json': pkg('web'), 'packages/web/package-lock.json': lock });
  const version = (file) => JSON.parse(readFileSync(join(dir, file), 'utf8')).version;
  const web = { npmPublish: false, pkgRoot: 'packages/web' };
  verifyConditions(web, context(dir));
  await prepare(web, context(dir));
  assert.deepEqual([version('package.json'), version('packages/web/package.json'), version('packages/web/package-lock.json')], ['1.0.0', '1.2.3', '1.2.3']);
  // Writing the version it already has is no error.
  await prepare(web, context(dir));
});

test('prepare never runs an npm of the caller, and fails when npm does', async (t) => {
  const dir = folder(t, { 'package.json': '{"name":"x","version":"1.0.0"}', 'node_modules/.bin/npm': '#!/bin/sh\ntouch ran\n' });
  chmodSync(join(dir, 'node_modules/.bin/npm'), 0o755);
  await prepare(config, context(dir));
  assert.equal(existsSync(join(dir, 'ran')), false);
  assert.equal(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version, '1.2.3');
  await assert.rejects(prepare(config, context(dir, 'not-a-version')), /npm version failed \(exit code 1\)\.\nnpm error Invalid version/);
  await assert.rejects(prepare(config, context(dir, '1.2.4', { PATH: dir })), /ENOENT/);
});

test('npm reads no user npmrc and does not look for a new npm', async (t) => {
  const dir = folder(t, { 'package.json': '{"name":"x","version":"1.0.0"}', 'bin/npm': '#!/bin/sh\nprintf "%s\\n" "$@" > args\n' });
  chmodSync(join(dir, 'bin/npm'), 0o755);
  await prepare(config, context(dir, '1.2.3', { PATH: `${join(dir, 'bin')}:${process.env.PATH}` }));
  const args = readFileSync(join(dir, 'args'), 'utf8').split('\n');
  const file = args[args.indexOf('--userconfig') + 1];
  assert.match(file, /npm-version-[^/]+\/\.npmrc$/);
  assert.equal(existsSync(dirname(file)), false, 'the temp folder is gone');
  assert.ok(args.includes('--no-update-notifier'));
});

test('a killed npm is reported with its signal, and the temp folder is gone', async (t) => {
  const dir = folder(t, { 'package.json': '{"name":"x","version":"1.0.0"}', 'bin/npm': '#!/bin/sh\nkill -9 $$\n', 'tmp/keep': '' });
  const { TMPDIR } = process.env;
  t.after(() => (TMPDIR === undefined ? delete process.env.TMPDIR : (process.env.TMPDIR = TMPDIR)));
  process.env.TMPDIR = join(dir, 'tmp');
  chmodSync(join(dir, 'bin/npm'), 0o755);
  await assert.rejects(prepare(config, context(dir, '1.2.3', { PATH: `${join(dir, 'bin')}:${process.env.PATH}` })), /npm version failed \(SIGKILL\)\.$/);
  assert.deepEqual(readdirSync(join(dir, 'tmp')), ['keep']);
});

test('verifyConditions refuses a missing, broken or nameless package.json, and publishing', (t) => {
  assert.throws(() => verifyConditions(config, context(folder(t, {}))), /Cannot read .*package\.json \(ENOENT\)\. Set bump_package_json: false/);
  assert.throws(() => verifyConditions(config, context(folder(t, { 'package.json': '{' }))), /not valid JSON/);
  for (const text of ['{}', 'null', '{"name":""}', '{"name":1}']) {
    assert.throws(() => verifyConditions(config, context(folder(t, { 'package.json': text }))), /has no "name"/, text);
  }
  const ok = folder(t, { 'package.json': '{"name":"x"}' });
  verifyConditions(config, context(ok));
  assert.throws(() => verifyConditions({ pkgRoot: '.' }, context(ok)), /never publishes/);
});
