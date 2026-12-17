// Recovery record and integrity checks for lib-publish.yml (#41).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkPacked,
  fetchRecordText,
  formatRecord,
  parseRecord,
  planRelease,
  planResume,
  recordRelease,
  registryIntegrity,
  resolvePublishSet,
} from './lib-release.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lib-release.mjs');
const A = '@singleton-sd/a';
const B = '@singleton-sd/b';
const IA = `sha512-${'A'.repeat(86)}==`;
const IB = `sha512-${'B'.repeat(86)}==`;
const IX = `sha512-${'X'.repeat(86)}==`;
const SHA = 'a'.repeat(40);

const record = (over = {}) =>
  parseRecord(
    formatRecord({
      tag: 'v1.0.0',
      version: '1.0.0',
      releaseSha: SHA,
      workingDirectory: '.',
      packages: [
        { name: A, dir: 'packages/a', integrity: IA },
        { name: B, dir: 'packages/b', integrity: IB },
      ],
      ...over,
    }),
    { tag: 'v1.0.0' },
  );

test('resolvePublishSet: missing publishes, recorded skips, unrecorded verifies, mismatch fails', () => {
  const reg = { [A]: IA };
  const lookup = (name) => reg[name] ?? null;
  assert.deepEqual(resolvePublishSet({ members: [A, B], version: '1.0.0', registryIntegrity: lookup, record: record() }), {
    publish: [B],
    verify: {},
    skipped: [A],
  });
  // No record (first release, adoption): an existing version is packed and compared.
  assert.deepEqual(resolvePublishSet({ members: [A, B], version: '1.0.0', registryIntegrity: lookup }), {
    publish: [B],
    verify: { [A]: IA },
    skipped: [],
  });
  assert.throws(
    () => resolvePublishSet({ members: [A], version: '1.0.0', registryIntegrity: () => IX, record: record() }),
    /not the tarball v1\.0\.0 recorded/,
  );
});

test('parseRecord round-trips formatRecord and refuses bad records', () => {
  const r = record();
  assert.equal(r.releaseSha, SHA);
  assert.deepEqual(r.packages.map((p) => p.dir), ['packages/a', 'packages/b']);
  const text = (data) => JSON.stringify({ schema: 1, tag: 'v1.0.0', version: '1.0.0', release_sha: SHA, working_directory: '.', packages: [{ name: A, dir: 'packages/a', integrity: IA }], ...data });
  const bad = [
    [{ schema: 2 }, /schema/],
    [{ tag: 'v2.0.0' }, /tag is/],
    [{ version: '1.0.1' }, /version/],
    [{ release_sha: 'main' }, /release_sha/],
    [{ working_directory: '' }, /working_directory/],
    [{ packages: [] }, /packages is empty/],
    [{ packages: [{ name: 'left-pad', dir: 'x', integrity: IA }] }, /@singleton-sd/],
    [{ packages: [{ name: A, dir: '../x', integrity: IA }] }, /Invalid package folder/],
    [{ packages: [{ name: A, dir: 'x', integrity: 'sha1-abc' }] }, /sha512/],
    [{ packages: [{ name: A, dir: 'x', integrity: IA }, { name: A, dir: 'y', integrity: IA }] }, /twice/],
  ];
  for (const [data, re] of bad) assert.throws(() => parseRecord(text(data), { tag: 'v1.0.0' }), re, JSON.stringify(data));
  assert.throws(() => parseRecord('nope', { tag: 'v1.0.0' }), /not JSON/);
});

test('planResume: from the recorded commit and folders only', () => {
  const pkgs = [
    { dir: 'packages/a', name: A, version: '1.0.0' },
    { dir: 'packages/b', name: B, version: '1.0.0' },
  ];
  const lookup = (name) => (name === A ? IA : null);
  const p = planResume({ record: record(), packages: pkgs, tagSha: SHA, registryIntegrity: lookup });
  assert.equal(p.sourceSha, SHA);
  assert.equal(p.needsTag, false);
  assert.equal(p.needsBumpCommit, false);
  assert.deepEqual(p.set.publish, [B]);
  assert.throws(() => planResume({ record: record(), packages: pkgs, tagSha: 'b'.repeat(40), registryIntegrity: lookup }), /points at/);
  assert.throws(() => planResume({ record: record(), packages: [pkgs[0]], tagSha: SHA, registryIntegrity: lookup }), /is not @singleton-sd\/b/);
  assert.throws(
    () => planResume({ record: record(), packages: [pkgs[0], { ...pkgs[1], version: '1.0.1' }], tagSha: SHA, registryIntegrity: lookup }),
    /expected 1\.0\.0/,
  );
});

test('planRelease reports the members of the release', () => {
  const base = { packages: [{ name: A, version: '1.0.0' }, { name: B, version: '1.0.0' }], headMessage: 'feat: x', headSha: SHA, tagCommit: () => SHA };
  assert.deepEqual(planRelease({ ...base, tags: ['v1.0.0'], messages: ['feat: x'], isPublished: () => true }).members, [A, B]);
  // b was added after v1.0.0: a retry of v1.0.0 covers a only.
  const retry = planRelease({
    ...base,
    tags: ['v1.0.0'],
    messages: [],
    isPublished: (name) => name !== A,
    existedAtTag: (_tag, pkg) => pkg.name === A,
  });
  assert.deepEqual(retry.members, [A]);
});

test('checkPacked: fails on a different existing version, returns record packages', () => {
  const checked = `/t/a.tgz\t${A}@1.0.0\t${IA}\n/t/b.tgz\t${B}@1.0.0\t${IB}\n`;
  const members = [{ name: A, dir: 'packages/a' }, { name: B, dir: 'packages/b' }];
  assert.deepEqual(checkPacked({ checked, verify: { [A]: IA }, members }), [
    { name: A, dir: 'packages/a', integrity: IA },
    { name: B, dir: 'packages/b', integrity: IB },
  ]);
  assert.throws(() => checkPacked({ checked, verify: { [A]: IX }, members }), /different contents/);
  assert.throws(() => checkPacked({ checked: `/t/b.tgz\t${B}@1.0.0\t${IB}\n`, verify: { [A]: IA }, members }), /packed nothing/);
});

test('registryIntegrity and fetchRecordText map 404 and empty answers to null', () => {
  const notFound = Object.assign(new Error('x'), { stderr: 'npm ERR! code E404' });
  assert.equal(registryIntegrity(A, '1.0.0', 'r', () => { throw notFound; }), null);
  assert.equal(registryIntegrity(A, '1.0.0', 'r', () => ''), null);
  assert.equal(registryIntegrity(A, '1.0.0', 'r', () => IA), IA);
  assert.throws(() => registryIntegrity(A, '1.0.0', 'r', () => 'sha1-zz'), /unexpected dist.integrity/);
  assert.throws(() => registryIntegrity(A, '1.0.0', 'r', () => { throw new Error('E401'); }), /E401/);
  const gh404 = Object.assign(new Error('x'), { stderr: 'gh: Not Found (HTTP 404)' });
  assert.equal(fetchRecordText('o/r', 'v1.0.0', () => { throw gh404; }), null);
  assert.equal(fetchRecordText('o/r', 'v1.0.0', () => JSON.stringify({ assets: [{ id: 1, name: 'other' }] })), null);
  const calls = [];
  const text = fetchRecordText('o/r', 'v1.0.0', (_bin, args) => {
    calls.push(args.at(-1));
    return args.at(-1).endsWith('/7') ? 'REC' : JSON.stringify({ assets: [{ id: 7, name: 'lib-publish.json' }] });
  });
  assert.equal(text, 'REC');
  assert.deepEqual(calls, ['repos/o/r/releases/tags/v1.0.0', 'repos/o/r/releases/assets/7']);
});

test('recordRelease creates the release and uploads the record; never replaces a different one', () => {
  const env = {
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REPOSITORY: 'o/r',
    VERSION: '1.0.0',
    TAG: 'v1.0.0',
    RELEASE_SHA: SHA,
    MEMBERS: JSON.stringify([{ name: A, dir: 'packages/a' }]),
    RECORD_PACKAGES: JSON.stringify([{ name: A, dir: 'packages/a', integrity: IA }]),
  };
  let uploaded = null;
  const calls = [];
  const fake = (existing) => (bin, args) => {
    calls.push(args.slice(0, 2).join(' '));
    if (args[0] === 'api') {
      if (existing === null) throw Object.assign(new Error('x'), { stderr: 'HTTP 404' });
      return args.at(-1).endsWith('/9') ? existing : JSON.stringify({ assets: [{ id: 9, name: 'lib-publish.json' }] });
    }
    if (args[0] === 'release' && args[1] === 'view') throw new Error('release not found');
    if (args[0] === 'release' && args[1] === 'upload') uploaded = JSON.parse(readFileSync(args[3], 'utf8'));
    return '';
  };
  recordRelease(env, fake(null));
  assert.deepEqual(calls, ['api repos/o/r/releases/tags/v1.0.0', 'release view', 'release create', 'release upload']);
  assert.equal(uploaded.release_sha, SHA);
  assert.deepEqual(uploaded.packages, [{ name: A, dir: 'packages/a', integrity: IA }]);
  // Same record already there: nothing to do. A different one: refuse.
  calls.length = 0;
  recordRelease(env, fake(JSON.stringify(uploaded)));
  assert.deepEqual(calls, ['api repos/o/r/releases/tags/v1.0.0', 'api -H']);
  assert.throws(() => recordRelease(env, fake(JSON.stringify({ ...uploaded, release_sha: 'b'.repeat(40) }))), /different lib-publish.json/);
  assert.throws(() => recordRelease({ ...env, RECORD_PACKAGES: '[]' }, fake(null)), /No packed integrity/);
  assert.throws(() => recordRelease({ ...env, GITHUB_REF: 'refs/heads/x' }, fake(null)), /only allowed from main/);
});

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}

test('CLI: resume_tag publishes the missing package from the tagged commit after it moved', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lib-resume-'));
  for (const [sub, name] of [['packages/a', A], ['packages/b', B]]) {
    mkdirSync(path.join(dir, sub), { recursive: true });
    writeFileSync(path.join(dir, sub, 'package.json'), `${JSON.stringify({ name, version: '1.0.0' })}\n`);
  }
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.invalid');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'feat: first');
  git(dir, 'tag', '-a', 'v1.0.0', '-m', 'v1.0.0');
  const tagSha = git(dir, 'rev-parse', 'HEAD');
  // After the partial release, b moves to libs/b on main.
  mkdirSync(path.join(dir, 'libs'));
  renameSync(path.join(dir, 'packages/b'), path.join(dir, 'libs/b'));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', 'chore: move b');

  const bin = mkdtempSync(path.join(tmpdir(), 'lib-resume-bin-'));
  const rec = formatRecord({
    tag: 'v1.0.0',
    version: '1.0.0',
    releaseSha: tagSha,
    workingDirectory: '.',
    packages: [
      { name: A, dir: 'packages/a', integrity: IA },
      { name: B, dir: 'packages/b', integrity: IB },
    ],
  });
  writeFileSync(path.join(bin, 'record.json'), rec);
  writeFileSync(
    path.join(bin, 'npm'),
    `#!/bin/sh\nif [ "$2" = "${A}@1.0.0" ]; then echo '${IA}'; exit 0; fi\necho 'npm ERR! code E404' >&2; exit 1\n`,
  );
  writeFileSync(
    path.join(bin, 'gh'),
    `#!/bin/sh\ncase "$*" in\n  *releases/assets/5) cat '${path.join(bin, 'record.json')}' ;;\n  *releases/tags/v1.0.0) echo '{"assets":[{"id":5,"name":"lib-publish.json"}]}' ;;\n  *) echo "unexpected gh $*" >&2; exit 1 ;;\nesac\n`,
  );
  chmodSync(path.join(bin, 'npm'), 0o755);
  chmodSync(path.join(bin, 'gh'), 0o755);
  const out = path.join(bin, 'out');
  writeFileSync(out, '');
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    GITHUB_REF: 'refs/heads/main',
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_OUTPUT: out,
    PACKAGES: 'packages/a\nlibs/b',
    RESUME_TAG: 'v1.0.0',
  };
  execFileSync(process.execPath, [SCRIPT, 'plan'], { cwd: dir, env, stdio: 'pipe' });
  const outputs = readFileSync(out, 'utf8');
  assert.match(outputs, /^kind=release$/m);
  assert.match(outputs, /^tag=v1\.0\.0$/m);
  assert.match(outputs, new RegExp(`^source_sha=${tagSha}$`, 'm'));
  assert.match(outputs, /^needs_tag=false$/m);
  assert.match(outputs, /^publish_dirs=packages\/b$/m);
  assert.match(outputs, /^publish_count=1$/m);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), tagSha);
  // Not a dispatch: refused before anything is read.
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, 'plan'], { cwd: dir, env: { ...env, GITHUB_EVENT_NAME: 'push' }, stdio: 'pipe' }),
    (error) => /only accepted on workflow_dispatch/.test(String(error.stderr)),
  );
  // Another working_directory than the release used: refused.
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, 'plan'], { cwd: dir, env: { ...env, WORKING_DIRECTORY: 'libs' }, stdio: 'pipe' }),
    (error) => /working_directory/.test(String(error.stderr)),
  );
});
