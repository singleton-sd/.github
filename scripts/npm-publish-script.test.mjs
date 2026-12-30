// npm-publish.mjs with a stub npm that records how it was called (.github#451).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkManifest } from './npm-publish.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'npm-publish.mjs');
const TOKEN = 'id-token-request-secret';
const REGISTRY = 'https://registry.npmjs.org/';
const roots = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

const STUB = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { log, body } = JSON.parse(fs.readFileSync(path.join(__dirname, 'stub.json'), 'utf8'));
const args = process.argv.slice(2);
const at = (flag) => args[args.indexOf(flag) + 1];
fs.appendFileSync(log, JSON.stringify({
  args, cwd: process.cwd(), files: fs.readdirSync('.'), env: process.env, home: fs.readdirSync(process.env.HOME),
  configs: [at('--userconfig'), at('--globalconfig')].filter((file) => fs.existsSync(file)),
}) + '\\n');
eval(body);
`;

/** A runner temp folder that holds a planted npm config, the tarball npm pack makes of manifest, and a stub npm. */
function setup(manifest = {}, body = '', files = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'npm-publish-test-'));
  roots.push(root);
  const temp = path.join(root, 'temp');
  const dir = path.join(temp, 'artifact');
  const pkg = path.join(root, 'package');
  const bin = path.join(root, 'bin');
  for (const folder of [dir, pkg, bin]) mkdirSync(folder, { recursive: true });
  for (const planted of [temp, dir]) {
    writeFileSync(path.join(planted, '.npmrc'), 'registry=https://planted.invalid/\n');
    writeFileSync(path.join(planted, 'package.json'), '{}');
  }
  writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@singleton-sd/thing', version: '1.2.3', ...manifest }));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(pkg, name)), { recursive: true });
    writeFileSync(path.join(pkg, name), text);
  }
  const tarball = path.join(dir, 'singleton-sd-thing-1.2.3.tgz');
  const tar = spawnSync('tar', ['--format=ustar', '-czf', tarball, '-C', root, 'package/package.json', ...Object.keys(files).map((name) => `package/${name}`)], { encoding: 'utf8' });
  assert.equal(tar.status, 0, tar.stderr);
  const log = path.join(root, 'calls');
  writeFileSync(path.join(bin, 'npm'), STUB);
  chmodSync(path.join(bin, 'npm'), 0o755);
  writeFileSync(path.join(bin, 'stub.json'), JSON.stringify({ log, body }));
  return { root, temp, tarball, log, bin };
}

function run(f, extra = {}, args = []) {
  const env = {
    PATH: `${f.bin}:${process.env.PATH}`,
    HOME: f.temp,
    RUNNER_TEMP: f.temp,
    TARBALL: f.tarball,
    NAME: '@singleton-sd/thing',
    VERSION: '1.2.3',
    DIST_TAG: 'latest',
    ACCESS: 'public',
    PROVENANCE: 'true',
    GITHUB_ACTIONS: 'true',
    GITHUB_SHA: 'a'.repeat(40),
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.invalid/',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: TOKEN,
    ...extra,
  };
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: 'utf8', maxBuffer: 2 ** 26 });
  const calls = existsSync(f.log) ? readFileSync(f.log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
  return { ...r, calls };
}

function refused(r, message) {
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, message);
  assert.match(r.stdout, /^::error::[^\n]*\n$/, 'one error line');
  assert.equal(r.calls.length, 0, 'npm must not run');
}

test('npm runs once with exactly the expected arguments, from an empty folder', () => {
  const f = setup();
  const r = run(f);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.calls.length, 1);
  const [{ args, cwd, files, home, configs, env }] = r.calls;
  assert.equal(path.dirname(path.dirname(cwd)), f.temp);
  const at = path.join(path.dirname(cwd), 'home');
  assert.deepEqual(args, [
    'publish', f.tarball, '--ignore-scripts', '--tag', 'latest', '--access', 'public', '--registry', REGISTRY, '--provenance',
    '--prefix', cwd, '--userconfig', path.join(at, 'user.npmrc'), '--globalconfig', path.join(at, 'global.npmrc'),
  ]);
  assert.deepEqual([files, home, configs], [[], [], []], 'the folders are empty and the config files do not exist');
  assert.equal(env.HOME, at);
  assert.match(r.stdout, /Published @singleton-sd\/thing@1\.2\.3 with the dist-tag latest\./);
  assert.deepEqual(readdirSync(f.temp).sort(), ['.npmrc', 'artifact', 'package.json'], 'its folder is removed');
});

test('provenance, access and the tag follow the caller', () => {
  const r = run(setup(), { PROVENANCE: 'false', ACCESS: 'restricted', DIST_TAG: 'backport' });
  assert.equal(r.status, 0, r.stderr);
  const { args } = r.calls[0];
  assert.ok(!args.includes('--provenance'));
  assert.equal(args[args.indexOf('--access') + 1], 'restricted');
  assert.equal(args[args.indexOf('--tag') + 1], 'backport');
});

test('npm gets only the variables it needs', () => {
  const wanted = [
    'PATH', 'CI', 'GITHUB_ACTIONS', 'ACTIONS_ID_TOKEN_REQUEST_URL', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
    'GITHUB_EVENT_NAME', 'GITHUB_REF', 'GITHUB_REPOSITORY', 'GITHUB_REPOSITORY_ID', 'GITHUB_REPOSITORY_OWNER_ID', 'GITHUB_RUN_ATTEMPT',
    'GITHUB_RUN_ID', 'GITHUB_SERVER_URL', 'GITHUB_SHA', 'GITHUB_WORKFLOW_REF', 'RUNNER_ENVIRONMENT',
  ];
  const refusedNames = [
    'npm_config_registry', 'NPM_CONFIG_USERCONFIG', 'NODE_AUTH_TOKEN', 'NPM_TOKEN', 'NPM_ID_TOKEN', 'SIGSTORE_ID_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN',
    'GITHUB_ENV', 'GITHUB_OUTPUT', 'GITHUB_PATH', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'PREFIX', 'XDG_CONFIG_HOME', 'TMPDIR',
  ];
  const r = run(setup(), {
    ...Object.fromEntries([...wanted, ...refusedNames].filter((name) => name !== 'PATH').map((name) => [name, `value-of-${name}`])),
    // One node accepts for itself, since this script runs with it too.
    NODE_OPTIONS: '--no-warnings',
  });
  assert.equal(r.status, 0, r.stderr);
  const { env } = r.calls[0];
  const names = Object.keys(env).filter((name) => !['PWD', 'SHLVL', '_', 'OLDPWD', '__CF_USER_TEXT_ENCODING'].includes(name));
  assert.deepEqual(names.sort(), [...wanted, 'HOME', 'NODE_DISABLE_COMPILE_CACHE', 'TMPDIR'].sort());
  for (const name of wanted.slice(1)) assert.equal(env[name], `value-of-${name}`);
  assert.equal(env.TMPDIR, env.HOME);
});

test('a publishConfig that differs from what the caller asks for stops the run before npm', () => {
  for (const [config, message] of [
    [{ registry: 'https://evil.invalid/' }, /publishConfig\.registry is "https:\/\/evil\.invalid\/", not/],
    [{ registry: ['https://registry.npmjs.org/'] }, /publishConfig\.registry is/],
    [{ registry: 'https://registry.npmjs.org//' }, /publishConfig\.registry is/],
    [{ tag: 'next' }, /publishConfig\.tag is "next", not "latest"/],
    [{ access: 'restricted' }, /publishConfig\.access is/],
    [{ provenance: false }, /publishConfig\.provenance is false, not true/],
    [{ provenance: 'true' }, /publishConfig\.provenance is/],
    [{ '@singleton-sd:registry': REGISTRY }, /publishConfig\.@singleton-sd:registry is not allowed/],
    [{ proxy: 'http://evil.invalid' }, /publishConfig\.proxy is not allowed/],
    [[], /publishConfig must be an object/],
    [null, /publishConfig must be an object/],
    ['x', /publishConfig must be an object/],
  ]) refused(run(setup({ publishConfig: config })), message);
});

test('a top-level tag, dist or deprecated stops the run before npm, whatever it says', () => {
  for (const tag of ['latest', 'backport', '', null]) refused(run(setup({ tag }), { DIST_TAG: 'backport' }), /has a top-level "tag"/);
  refused(run(setup({ dist: { signatures: [] } })), /has a top-level "dist"/);
  refused(run(setup({ deprecated: 'x' })), /has a top-level "deprecated"/);
});

test('a .git in the tarball stops the run before npm', () => {
  refused(run(setup({}, '', { '.git/HEAD': 'a'.repeat(40) })), /is in a \.git folder/);
  refused(run(setup({}, '', { 'lib/.git': 'gitdir: x' })), /is a \.git file/);
  assert.equal(run(setup({}, '', { 'lib/index.js': '', '.gitignore': '' })).status, 0);
});

test('RUNNER_TEMP in a git repository stops the run before npm', () => {
  for (const at of ['temp', '.']) {
    const f = setup();
    mkdirSync(path.join(f.root, at, '.git'));
    refused(run(f), /RUNNER_TEMP is in a git repository/);
  }
});

test('a long output of npm does not stop it', () => {
  const r = run(setup({}, `process.stdout.write('x'.repeat(3 * 2 ** 20));`));
  assert.equal(r.status, 0, r.stderr);
});

test('package.json must be an object', () => {
  for (const manifest of [null, 1, 'x']) assert.throws(() => checkManifest(manifest, {}), /package\.json is not an object/);
});

test('a publishConfig with the same values, or with settings only pnpm reads, is accepted', () => {
  const publishConfig = { registry: 'https://registry.npmjs.org', access: 'public', tag: 'latest', provenance: true, directory: 'dist', executableFiles: [], linkDirectory: true };
  const r = run(setup({ publishConfig }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.calls.length, 1);
});

test('the tarball must be the planned package, as a plain file', () => {
  refused(run(setup({ name: '@singleton-sd/other' })), /holds "@singleton-sd\/other" "1\.2\.3", not/);
  refused(run(setup({ version: '1.2.4' })), /holds "@singleton-sd\/thing" "1\.2\.4", not/);
  const f = setup();
  const link = path.join(f.temp, 'link.tgz');
  symlinkSync(f.tarball, link);
  refused(run(f, { TARBALL: link }), /not a plain file/);
  refused(run(f, { TARBALL: path.join(f.temp, 'a b.tgz') }), /not a plain file name/);
  const broken = path.join(f.temp, 'broken.tgz');
  writeFileSync(broken, 'not a tarball');
  refused(run(f, { TARBALL: broken }), /broken\.tgz: /);
});

test('every input is checked before npm runs', () => {
  const f = setup();
  for (const name of ['RUNNER_TEMP', 'TARBALL', 'NAME', 'VERSION', 'DIST_TAG', 'ACCESS', 'PROVENANCE']) refused(run(f, { [name]: '' }), new RegExp(`${name} is empty: it must be`));
  for (const [name, values] of Object.entries({
    RUNNER_TEMP: ['temp'],
    TARBALL: ['artifact/x.tgz', '--dry-run'],
    NAME: ['Thing', '@a/b/c', '--x y', 'a\nb', 'a'.repeat(215)],
    VERSION: ['v1.2.3', '1.2', '01.2.3', '1.2.3+build', '1.2.3-01', '1.2.3\n', `1.2.3-${'a'.repeat(251)}`],
    DIST_TAG: ['v1', 'x', 'x.1', 'vv1.2', '1.2.3', '--force', 'Latest', 'a b', 'latest\n', 'a'.repeat(101)],
    ACCESS: ['private'],
    PROVENANCE: ['yes', 'TRUE'],
  })) for (const value of values) refused(run(f, { [name]: value }), new RegExp(`${name} is .*must be`));
  refused(run(f, {}, ['publish']), /takes no arguments/);
});

test('valid tags, names and versions that look odd are accepted', () => {
  for (const DIST_TAG of ['next', 'canary-1.2', 'x-ray', 'v-next', 'beta_1']) assert.equal(run(setup(), { DIST_TAG }).status, 0, DIST_TAG);
  const r = run(setup({ name: 'thing', version: '1.2.3-rc.1' }), { NAME: 'thing', VERSION: '1.2.3-rc.1', DIST_TAG: 'next' });
  assert.equal(r.status, 0, r.stderr);
});

test('when npm fails the run fails, shows its output with commands stopped, and prints no token', () => {
  const f = setup({}, `console.log('out ##[error]x ' + process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN); console.error('::error::err ' + process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN); process.exitCode = 7;`);
  const r = run(f);
  assert.equal(r.status, 1);
  assert.equal(r.calls.length, 1);
  assert.ok(!(r.stdout + r.stderr).includes(TOKEN));
  const [, token] = /^::stop-commands::([0-9a-f]{32})\n/.exec(r.stdout);
  const shown = `::stop-commands::${token}\nout ##[error]x ***\n\n::error::err ***\n\n::${token}::\n`;
  // The error comes after commands work again, on the same stream.
  assert.ok(r.stdout.startsWith(`${shown}::error::npm publish failed for @singleton-sd/thing@1.2.3 (exit 7)`), r.stdout);
  assert.equal(r.stderr, '');
  assert.deepEqual(readdirSync(f.temp).sort(), ['.npmrc', 'artifact', 'package.json'], 'its folder is removed');
});

test('npm killed by a signal, or missing, fails the run', () => {
  const killed = run(setup({}, `process.kill(process.pid, 'SIGKILL'); setTimeout(() => {}, 10000);`));
  assert.equal(killed.status, 1);
  assert.match(killed.stdout, /\n::error::.*SIGKILL/);
  const f = setup();
  rmSync(path.join(f.bin, 'npm'));
  const missing = run(f, { PATH: f.bin });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /\n::error::npm did not run to its end: .*ENOENT/);
  assert.doesNotMatch(missing.stdout, /Published/);
});
