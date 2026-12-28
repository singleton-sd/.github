// Tests for scripts/release-version-push.mjs (release-version.yml push job, .github#110).
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RELEASE_COMMITTER_EMAIL,
  allowedFiles,
  checkLockfile,
  checkPackageJson,
  hardenedEnv,
  makeGit,
  normalizeWorkingDirectory,
  parseNameStatusZ,
  push,
  readInputs,
  verify,
} from './release-version-push.mjs';
import { printable } from './workflow-command.mjs';

const ENV = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  GIT_AUTHOR_NAME: 'fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim();
const pkg = (version, extra = {}) => `${JSON.stringify({ name: 'fixture', version, private: true, ...extra }, null, 2)}\n`;

/**
 * origin (bare) with main at SOURCE; a planner clone that makes the release
 * commit + tag and bundles them; a pusher clone checked out at SOURCE.
 */
function fixture({ wd = '.', mutate, message = 'chore(release): v0.1.1 [skip ci]' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-push-'));
  const origin = join(dir, 'origin.git');
  const planner = join(dir, 'planner');
  const pusher = join(dir, 'pusher');
  sh(dir, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  sh(dir, 'clone', '--quiet', origin, planner);
  sh(planner, 'checkout', '--quiet', '-b', 'main');
  const base = wd === '.' ? planner : join(planner, wd);
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, 'package.json'), pkg('0.1.0'));
  writeFileSync(join(base, 'CHANGELOG.md'), '# Changelog\n');
  writeFileSync(join(planner, 'src.txt'), 'code\n');
  sh(planner, 'add', '-A');
  sh(planner, 'commit', '--quiet', '-m', 'fix: thing');
  sh(planner, 'push', '--quiet', 'origin', 'main');
  const sourceSha = sh(planner, 'rev-parse', 'HEAD');
  writeFileSync(join(base, 'package.json'), pkg('0.1.1'));
  writeFileSync(join(base, 'CHANGELOG.md'), '# Changelog\n\n## 0.1.1\n\n- thing\n');
  if (mutate) mutate({ planner, base });
  sh(planner, 'add', '-A');
  sh(planner, 'commit', '--quiet', '-m', message);
  const releaseSha = sh(planner, 'rev-parse', 'HEAD');
  sh(planner, 'tag', 'v0.1.1');
  const bundle = join(dir, 'release.bundle');
  sh(planner, 'bundle', 'create', bundle, 'refs/heads/main', 'refs/tags/v0.1.1', `^${sourceSha}`);
  sh(dir, 'clone', '--quiet', origin, pusher);
  sh(pusher, 'checkout', '--quiet', '--detach', sourceSha);
  const env = {
    BUNDLE: bundle,
    SOURCE_SHA: sourceSha,
    RELEASE_SHA: releaseSha,
    VERSION: '0.1.1',
    TAG: 'v0.1.1',
    TAG_PREFIX: 'v',
    WORKING_DIRECTORY: wd,
    BUMP_PACKAGE_JSON: 'true',
    DEFAULT_BRANCH: 'main',
    GITHUB_REF: 'refs/heads/main',
  };
  return { dir, origin, planner, pusher, sourceSha, releaseSha, env, git: makeGit(pusher, ENV) };
}

const quietly = (fn) => {
  const log = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
  }
};

test('push lands the release commit and tag atomically; a re-run is a no-op', () => {
  const f = fixture();
  const inputs = readInputs(f.env);
  assert.deepEqual(quietly(() => push(inputs, f.git, f.env)), { pushed: true });
  assert.equal(sh(f.origin, 'rev-parse', 'refs/heads/main'), f.releaseSha);
  assert.equal(sh(f.origin, 'rev-parse', 'refs/tags/v0.1.1'), f.releaseSha);
  assert.equal(sh(f.origin, 'cat-file', '-t', 'refs/tags/v0.1.1'), 'commit');
  assert.deepEqual(quietly(() => push(inputs, f.git, f.env)), { pushed: false });
});

test('a working_directory release verifies paths under it', () => {
  const f = fixture({ wd: 'packages/app' });
  quietly(() => verify(readInputs(f.env), f.git));
});

test('a non-normalised working_directory verifies as git prints it (.github#245)', () => {
  for (const wd of ['packages//web', 'packages/./web', './packages/web/', 'packages/web//']) {
    const f = fixture({ wd });
    quietly(() => verify(readInputs(f.env), f.git));
  }
  for (const [given, want] of [
    ['packages//web', 'packages/web'],
    ['packages/./web', 'packages/web'],
    ['./packages/web/', 'packages/web'],
    ['.//packages///web', 'packages/web'],
    ['.', '.'],
    ['./', '.'],
    ['.//', '.'],
    ['', '.'],
  ]) {
    assert.equal(normalizeWorkingDirectory(given), want, JSON.stringify(given));
  }
  assert.deepEqual(allowedFiles({ workingDirectory: 'packages//web', bumpPackageJson: false }), ['packages/web/CHANGELOG.md']);
  assert.deepEqual(allowedFiles({ workingDirectory: './', bumpPackageJson: false }), ['CHANGELOG.md']);
});

test('a working_directory with non-ASCII characters verifies (.github#215)', () => {
  const f = fixture({ wd: 'packages/marqué' });
  quietly(() => verify(readInputs(f.env), f.git));
});

test('a working_directory with a quote, backslash or control character verifies (.github#232)', () => {
  for (const wd of ['packages/a"b', 'packages/a\\b', 'packages/tab\there', 'packages/new\nline']) {
    const f = fixture({ wd });
    quietly(() => verify(readInputs(f.env), f.git));
  }
});

test('a file outside such a working_directory is still refused (.github#232)', () => {
  const f = fixture({
    wd: 'packages/a"b',
    mutate: ({ planner }) => writeFileSync(join(planner, 'packages/a"b.js'), 'evil\n'),
  });
  assert.throws(() => quietly(() => verify(readInputs(f.env), f.git)), /touches packages\/a"b\.js/);
});

test('verify escapes control characters in the paths it logs (.github#232)', () => {
  const f = fixture({ wd: 'pkg\n::stop-commands::x' });
  const lines = [];
  const log = console.log;
  console.log = (line) => lines.push(line);
  try {
    verify(readInputs(f.env), f.git);
  } finally {
    console.log = log;
  }
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /\n/);
  assert.match(lines[0], /pkg\\u000a::stop-commands::x\/CHANGELOG\.md/);
  assert.equal(printable('a\tb"c\\d\u007f'), 'a\\u0009b"c\\d\\u007f');
});

test('the CLI prints a release commit message whose body starts with :: as one ::error:: line (.github#247)', () => {
  // git drops a CR from the message; the body still starts with ::.
  const f = fixture({ message: 'chore(release): v0.1.1\n\n::stop-commands::y%' });
  const script = new URL('./release-version-push.mjs', import.meta.url).pathname;
  const r = spawnSync(process.execPath, [script, 'verify'], { cwd: f.pusher, env: { ...ENV, ...f.env }, encoding: 'utf8' });
  assert.equal(r.status, 1);
  const lines = (r.stdout + r.stderr).split(/\r\n|\r|\n/).filter(Boolean);
  assert.equal(lines.length, 1, r.stdout + r.stderr);
  assert.match(lines[0], /^::error::Release commit message is 'chore\(release\): v0\.1\.1%0A%0A::stop-commands::y%25', expected/);
});

test('parseNameStatusZ reads NUL-separated entries and fails closed on anything else (.github#232)', () => {
  assert.deepEqual(parseNameStatusZ('M\0a"b/CHANGELOG.md\0A\0x\ty\nz\0'), [
    { status: 'M', file: 'a"b/CHANGELOG.md' },
    { status: 'A', file: 'x\ty\nz' },
  ]);
  assert.deepEqual(parseNameStatusZ(''), []);
  assert.throws(() => parseNameStatusZ('M\0a\0M'), /odd number/);
  assert.throws(() => parseNameStatusZ('M\ta\0b\0'), /Unexpected/);
  assert.throws(() => parseNameStatusZ('R100\0a\0b\0'), /odd number|Unexpected/);
  assert.throws(() => parseNameStatusZ('M\0\0'), /Unexpected/);
});

test('a release commit touching another file is refused', () => {
  const f = fixture({ mutate: ({ planner }) => writeFileSync(join(planner, 'src.txt'), 'evil\n') });
  assert.throws(() => quietly(() => verify(readInputs(f.env), f.git)), /touches src\.txt/);
});

test('package.json may change only its version', () => {
  const f = fixture({
    mutate: ({ base }) => writeFileSync(join(base, 'package.json'), pkg('0.1.1', { scripts: { postinstall: 'x' } })),
  });
  assert.throws(() => quietly(() => verify(readInputs(f.env), f.git)), /more than the version field/);
});

test('a branch that moved since the plan pushes nothing', () => {
  const f = fixture();
  writeFileSync(join(f.planner, 'later.txt'), 'later\n');
  const other = join(f.dir, 'other');
  sh(f.dir, 'clone', '--quiet', f.origin, other);
  writeFileSync(join(other, 'later.txt'), 'later\n');
  sh(other, 'add', '-A');
  sh(other, 'commit', '--quiet', '-m', 'fix: later');
  sh(other, 'push', '--quiet', 'origin', 'main');
  assert.throws(() => quietly(() => push(readInputs(f.env), f.git, f.env)), /moved to/);
  assert.notEqual(sh(f.origin, 'rev-parse', 'refs/heads/main'), f.releaseSha);
  assert.equal(sh(f.origin, 'tag', '--list', 'v0.1.1'), '');
});

test('push refuses refs other than the default branch', () => {
  const f = fixture();
  const env = { ...f.env, GITHUB_REF: 'refs/heads/feature' };
  assert.throws(() => push(readInputs(env), f.git, env), /pushed from main only/);
});

test('an existing remote tag elsewhere is never moved', () => {
  const f = fixture();
  const other = join(f.dir, 'other');
  sh(f.dir, 'clone', '--quiet', f.origin, other);
  sh(other, 'tag', 'v0.1.1');
  sh(other, 'push', '--quiet', 'origin', 'refs/tags/v0.1.1');
  assert.throws(() => quietly(() => push(readInputs(f.env), f.git, f.env)), /Refusing to move it/);
});

test('RELEASE_SHA must match the bundle', () => {
  const f = fixture();
  const env = { ...f.env, RELEASE_SHA: f.sourceSha };
  assert.throws(() => quietly(() => verify(readInputs(env), f.git)), /expected RELEASE_SHA/);
});

test('input checks', () => {
  const base = {
    BUNDLE: 'x',
    SOURCE_SHA: 'a'.repeat(40),
    RELEASE_SHA: 'b'.repeat(40),
    VERSION: '1.2.3',
    TAG: 'v1.2.3',
  };
  assert.equal(readInputs(base).branch, 'main');
  assert.throws(() => readInputs({ ...base, TAG: 'v1.2.4' }), /does not match/);
  assert.throws(() => readInputs({ ...base, VERSION: '1.2' }), /X\.Y\.Z/);
  assert.throws(() => readInputs({ ...base, WORKING_DIRECTORY: '../x' }), /inside the repository/);
  assert.throws(() => readInputs({ ...base, SOURCE_SHA: 'abc' }), /SOURCE_SHA/);
  assert.throws(() => readInputs({ ...base, TAG_PREFIX: 'x' }), /TAG_PREFIX/);
});

test('allowed files and JSON checks', () => {
  assert.deepEqual(allowedFiles({ workingDirectory: '.', bumpPackageJson: false }), ['CHANGELOG.md']);
  assert.deepEqual(allowedFiles({ workingDirectory: 'a/b/', bumpPackageJson: true }), [
    'a/b/CHANGELOG.md',
    'a/b/package.json',
    'a/b/package-lock.json',
    'a/b/npm-shrinkwrap.json',
  ]);
  checkPackageJson(pkg('1.0.0'), pkg('1.0.1'), '1.0.1');
  assert.throws(() => checkPackageJson(pkg('1.0.0'), pkg('1.0.2'), '1.0.1'), /expected '1.0.1'/);
  const lock = (v, dep = '1') =>
    JSON.stringify({ name: 'f', version: v, packages: { '': { version: v }, 'node_modules/x': { version: dep } } });
  checkLockfile(lock('1.0.0'), lock('1.0.1'), '1.0.1', 'package-lock.json');
  assert.throws(() => checkLockfile(lock('1.0.0'), lock('1.0.1', '2'), '1.0.1', 'package-lock.json'), /more than/);
  const env = hardenedEnv({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' });
  assert.equal(env.GIT_CONFIG_COUNT, '3');
  assert.equal(env.GIT_CONFIG_KEY_1, 'core.hooksPath');
});

test('release-version.yml commits as RELEASE_COMMITTER_EMAIL, the identity the source_sha gate checks (.github#244)', () => {
  // The plan job's "Release into a local copy" step exports the App identity
  // that semantic-release commits with; run.mjs accepts a moved tip only if
  // each release commit's %ce equals RELEASE_COMMITTER_EMAIL. If the two
  // literals drift apart, every moved tip fails the gate.
  const workflow = readFileSync(new URL('../.github/workflows/release-version.yml', import.meta.url), 'utf8');
  const exported = [...workflow.matchAll(/^\s*export\b.*\bGIT_COMMITTER_EMAIL=("[^"]*"|'[^']*'|\S+)/gm)].map((m) =>
    m[1].replace(/^(["'])(.*)\1$/, '$2'),
  );
  assert.ok(exported.length > 0, 'release-version.yml exports no GIT_COMMITTER_EMAIL');
  for (const email of exported) assert.equal(email, RELEASE_COMMITTER_EMAIL);
});
