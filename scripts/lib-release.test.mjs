import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertMainRef,
  atomicPushArgs,
  bumpVersion,
  checkTagPrefix,
  isNpmNotFoundError,
  nextFreeVersion,
  packageIsPublished,
  parseDerived,
  parsePackageDirs,
  planRelease,
  readPackages,
  readRecordPackages,
  releaseNotes,
  resolveIncrement,
  sharedVersion,
  versionsFromTags,
} from './lib-release.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lib-release.mjs');
const A = '@singleton-sd/a';
const B = '@singleton-sd/b';

const plan = (over = {}) =>
  planRelease({
    packages: [
      { name: A, version: '0.3.1' },
      { name: B, version: '0.3.1' },
    ],
    tags: ['v0.3.1'],
    derived: null,
    headMessage: 'Merge pull request #1',
    headSha: 'h'.repeat(40),
    isPublished: () => true,
    tagCommit: (tag) => (tag === 'v0.3.1' ? 't'.repeat(40) : null),
    ...over,
  });

test('AC1: fix + feat on two packages plans one minor at one tag', () => {
  const result = plan({ derived: 'minor' });
  assert.equal(result.kind, 'release');
  assert.equal(result.version, '0.4.0');
  assert.equal(result.tag, 'v0.4.0');
  assert.equal(result.needsBumpCommit, true);
  assert.equal(result.needsTag, true);
  assert.deepEqual(result.publish, [A, B]);
  assert.equal(result.sourceSha, 'h'.repeat(40));
});

test('AC2: feat! is never an automatic major', () => {
  assert.throws(() => plan({ derived: 'breaking' }), /manual|workflow_dispatch/);
  assert.throws(() => plan({ derived: 'breaking' }), /Majors are never automatic/);
});

test('major only through workflow_dispatch with major: true', () => {
  assert.throws(() => plan({ derived: 'patch', major: true, eventName: 'push' }), /workflow_dispatch/);
  const result = plan({ derived: 'breaking', major: true, eventName: 'workflow_dispatch' });
  assert.equal(result.version, '1.0.0');
});

test('AC3: partial publish re-run finishes only the missing package, tag unmoved', () => {
  const result = plan({
    packages: [
      { name: A, version: '0.4.0' },
      { name: B, version: '0.4.0' },
    ],
    tags: ['v0.3.1', 'v0.4.0'],
    derived: 'minor',
    isPublished: (name, version) => !(name === B && version === '0.4.0'),
    tagCommit: (tag) => (tag === 'v0.4.0' ? 'c'.repeat(40) : null),
  });
  assert.equal(result.version, '0.4.0');
  assert.equal(result.retry, true);
  assert.equal(result.needsTag, false);
  assert.equal(result.needsBumpCommit, false);
  assert.equal(result.sourceSha, 'c'.repeat(40));
  assert.deepEqual(result.publish, [B]);
});

test('first release publishes the package.json version at HEAD', () => {
  const result = plan({ tags: [], tagCommit: () => null, isPublished: () => false });
  assert.equal(result.first, true);
  assert.equal(result.version, '0.3.1');
  assert.equal(result.needsTag, true);
  assert.equal(result.needsBumpCommit, false);
  assert.deepEqual(result.publish, [A, B]);
});

test('the release commit itself re-plans as an idempotent no-op', () => {
  const result = plan({ headMessage: 'chore(release): v0.3.1' });
  assert.equal(result.retry, true);
  assert.equal(result.needsTag, false);
  assert.deepEqual(result.publish, []);
});

test('nothing to release, unless force_release (DBT-11)', () => {
  assert.equal(plan({ derived: null }).kind, 'empty');
  const forced = plan({ derived: null, forceRelease: true });
  assert.equal(forced.version, '0.3.2');
});

test('packages must share one version', () => {
  assert.throws(
    () => sharedVersion([{ name: A, version: '0.1.0' }, { name: B, version: '0.2.0' }]),
    /share one version/,
  );
  assert.throws(() => sharedVersion([]), /No packages/);
});

test('helpers', () => {
  assert.equal(parseDerived('none'), null);
  assert.equal(parseDerived('breaking'), 'breaking');
  assert.throws(() => parseDerived(undefined), /classify step/);
  assert.throws(() => parseDerived('major'), /patch, minor, breaking or none/);
  assert.equal(releaseNotes(''), 'Published by lib-publish. lib-publish.json is the recovery record (resume_tag).');
  assert.match(releaseNotes('## 1.2.0\n\n- feat: x\n'), /^## 1\.2\.0\n\n- feat: x\n\nPublished by lib-publish\./);
  assert.equal(resolveIncrement({ derived: null, forceRelease: false }), null);
  assert.equal(bumpVersion('1.2.3', 'patch'), '1.2.4');
  assert.equal(nextFreeVersion('0.1.0', 'patch', ['v0.1.1']), '0.1.2');
  assert.deepEqual(versionsFromTags(['v0.10.0', 'v0.2.0', 'x', 'v1']), ['0.2.0', '0.10.0']);
  assert.throws(() => assertMainRef('refs/heads/feature'), /refs\/heads\/feature/);
  assert.throws(() => atomicPushArgs(['refs/heads/main']), /unexpected ref/);
  assert.deepEqual(atomicPushArgs(['HEAD:main', 'refs/tags/v1.2.3']), [
    'push',
    '--atomic',
    'origin',
    'HEAD:main',
    'refs/tags/v1.2.3',
  ]);
});

test('package folder list is validated', () => {
  assert.deepEqual(parsePackageDirs('packages/a\npackages/b'), ['packages/a', 'packages/b']);
  assert.deepEqual(parsePackageDirs(' . '), ['.']);
  assert.throws(() => parsePackageDirs(''), /empty/);
  assert.throws(() => parsePackageDirs('../x'), /without '\.\.'/);
  assert.throws(() => parsePackageDirs('/abs'), /relative/);
  assert.throws(() => parsePackageDirs('a b'), /Invalid/);
  assert.throws(() => parsePackageDirs('a,a'), /twice/);
});

test('registry lookups: E404 means not published, other errors fail', () => {
  assert.equal(packageIsPublished(A, '1.0.0', 'r', () => '1.0.0'), true);
  const notFound = Object.assign(new Error('x'), { stderr: 'npm error code E404' });
  assert.equal(isNpmNotFoundError(notFound), true);
  assert.equal(packageIsPublished(A, '1.0.0', 'r', () => { throw notFound; }), false);
  const denied = Object.assign(new Error('x'), { stderr: 'npm error code E401' });
  assert.throws(() => packageIsPublished(A, '1.0.0', 'r', () => { throw denied; }), /x/);
});

function fixtureRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'lib-release-'));
  for (const [sub, name] of [['packages/a', A], ['packages/b', B]]) {
    mkdirSync(path.join(dir, sub), { recursive: true });
    writeFileSync(path.join(dir, sub, 'package.json'), `${JSON.stringify({ name, version: '0.1.0' }, null, 2)}\n`);
  }
  return dir;
}

test('readPackages refuses non-@singleton-sd and private packages', () => {
  const dir = fixtureRepo();
  assert.equal(readPackages(dir, ['packages/a', 'packages/b']).length, 2);
  writeFileSync(path.join(dir, 'packages/a/package.json'), JSON.stringify({ name: 'left-pad', version: '1.0.0' }));
  assert.throws(() => readPackages(dir, ['packages/a']), /@singleton-sd/);
  writeFileSync(
    path.join(dir, 'packages/a/package.json'),
    JSON.stringify({ name: A, version: '1.0.0', private: true }),
  );
  assert.throws(() => readPackages(dir, ['packages/a']), /private/);
});

// .github#368: no symlink in a package path, inside or out.
test('readPackages refuses a package path that goes through a symlink', () => {
  const outer = fixtureRepo();
  const dir = path.join(outer, 'work');
  mkdirSync(path.join(dir, 'packages/c'), { recursive: true });
  mkdirSync(path.join(dir, 'packages/d'), { recursive: true });
  writeFileSync(path.join(dir, 'packages/d/package.json'), JSON.stringify({ name: A, version: '0.1.0' }));
  symlinkSync('../../packages/a', path.join(dir, 'packages/out'));
  symlinkSync('../../../packages/b/package.json', path.join(dir, 'packages/c/package.json'));
  symlinkSync('d', path.join(dir, 'packages/e'));
  for (const pkg of ['packages/out', 'packages/c', 'packages/e']) {
    assert.throws(() => readPackages(dir, [pkg]), /goes through a symlink/, pkg);
  }
  // A symlink in a middle folder, not only the last part.
  symlinkSync('../packages', path.join(dir, 'mid'));
  assert.throws(() => readPackages(dir, ['mid/a']), /goes through a symlink/);
  // package.json linked to a file in the same folder: git would stage the
  // unchanged link and leave the version out.
  mkdirSync(path.join(dir, 'packages/f'));
  writeFileSync(path.join(dir, 'packages/f/real.json'), JSON.stringify({ name: A, version: '0.1.0' }));
  symlinkSync('real.json', path.join(dir, 'packages/f/package.json'));
  assert.throws(() => readPackages(dir, ['packages/f']), /goes through a symlink/);
  // '.' with a symlinked root package.json.
  symlinkSync('packages/d/package.json', path.join(dir, 'package.json'));
  assert.throws(() => readPackages(dir, ['.']), /goes through a symlink/);
  assert.equal(readPackages(dir, ['packages/d'])[0].name, A);
  // The working directory itself may be reached through a symlink.
  symlinkSync(dir, path.join(outer, 'work-link'));
  assert.equal(readPackages(path.join(outer, 'work-link'), ['packages/d'])[0].name, A);
});

test('a resume names the record, not the packages input, for a symlinked folder', () => {
  const dir = fixtureRepo();
  symlinkSync('packages', path.join(dir, 'pkgs'));
  const record = { packages: [{ dir: 'pkgs/a' }] };
  assert.throws(
    () => readRecordPackages(dir, record, 'v1.4.0'),
    (error) =>
      error.message === "v1.4.0's lib-publish.json lists pkgs/a, which goes through a symlink. Publish it by hand from the tag.",
  );
  assert.equal(readRecordPackages(dir, { packages: [{ dir: 'packages/a' }] }, 'v1.4.0')[0].name, A);
});

test('apply writes one version to every package.json; plan refuses non-main without dry_run', () => {
  const dir = fixtureRepo();
  const env = { PATH: process.env.PATH, PACKAGES: 'packages/a\npackages/b', VERSION: '0.2.0' };
  execFileSync(process.execPath, [SCRIPT, 'apply'], { cwd: dir, env, stdio: 'pipe' });
  for (const sub of ['packages/a', 'packages/b']) {
    assert.equal(JSON.parse(readFileSync(path.join(dir, sub, 'package.json'), 'utf8')).version, '0.2.0');
  }
  assert.throws(
    () =>
      execFileSync(process.execPath, [SCRIPT, 'apply'], {
        cwd: dir,
        env: { ...env, VERSION: 'v0.2.0' },
        stdio: 'pipe',
      }),
    /X\.Y\.Z/,
  );
  assert.throws(
    () =>
      execFileSync(process.execPath, [SCRIPT, 'plan'], {
        cwd: dir,
        env: { ...env, GITHUB_REF: 'refs/heads/feature/x', DRY_RUN: 'false' },
        stdio: 'pipe',
      }),
    (error) => /refs\/heads\/feature\/x/.test(String(error.stderr)),
  );
});

test('tag_prefix keeps fixture tags apart from this repo v1.x.y tags', () => {
  const result = plan({
    tags: ['v1.9.0', 'fixture-v0.3.1'],
    tagPrefix: 'fixture-v',
    derived: 'patch',
    tagCommit: () => null,
  });
  assert.equal(result.tag, 'fixture-v0.3.2');
  assert.deepEqual(versionsFromTags(['v1.0.0', 'fixture-v0.2.0'], 'fixture-v'), ['0.2.0']);
  assert.deepEqual(atomicPushArgs(['refs/tags/fixture-v0.1.0'], 'fixture-v').at(-1), 'refs/tags/fixture-v0.1.0');
  assert.throws(() => atomicPushArgs(['refs/tags/v0.1.0'], 'fixture-v'), /unexpected ref/);
  assert.throws(() => checkTagPrefix('release'), /Invalid tag_prefix/);
  assert.throws(() => checkTagPrefix('a.b-v'), /Invalid tag_prefix/);
});

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}

test('tag commits the bump, tags it and pushes both atomically; never moves a tag', () => {
  const remote = mkdtempSync(path.join(tmpdir(), 'lib-release-remote-'));
  git(remote, 'init', '--bare', '-b', 'main');
  const dir = fixtureRepo();
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.invalid');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'feat: first');
  git(dir, 'remote', 'add', 'origin', remote);
  git(dir, 'push', 'origin', 'main');
  git(dir, 'fetch', 'origin');
  const sha = git(dir, 'rev-parse', 'HEAD');
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GITHUB_REF: 'refs/heads/main',
    PACKAGES: 'packages/a\npackages/b',
    VERSION: '0.2.0',
    TAG: 'v0.2.0',
    SOURCE_SHA: sha,
    NEEDS_BUMP_COMMIT: 'true',
  };
  execFileSync(process.execPath, [SCRIPT, 'tag'], { cwd: dir, env, stdio: 'pipe' });
  const tagged = git(remote, 'rev-parse', 'v0.2.0^{commit}');
  assert.equal(git(remote, 'rev-parse', 'main'), tagged);
  assert.equal(git(remote, 'log', '-1', '--format=%s', 'main'), 'chore(release): v0.2.0');
  assert.deepEqual(git(remote, 'diff', '--name-only', sha, tagged).split('\n').sort(), [
    'packages/a/package.json',
    'packages/b/package.json',
  ]);

  // A tag that already points at another commit is never moved.
  git(dir, 'reset', '--hard', sha);
  assert.throws(
    () =>
      execFileSync(process.execPath, [SCRIPT, 'tag'], {
        cwd: dir,
        env: { ...env, NEEDS_BUMP_COMMIT: 'false' },
        stdio: 'pipe',
      }),
    (error) => /Refusing to move it/.test(String(error.stderr)),
  );
  // A re-run of the tag job (record step failed after the push) finds its
  // own bump tagged on top of SOURCE_SHA: no second bump, nothing pushed (#41).
  const out = path.join(dir, '..', `${path.basename(dir)}-out`);
  writeFileSync(out, '');
  // A later clock, so a second bump would be a different commit.
  const later = { GIT_AUTHOR_DATE: '2030-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' };
  execFileSync(process.execPath, [SCRIPT, 'tag'], { cwd: dir, env: { ...env, ...later, GITHUB_OUTPUT: out }, stdio: 'pipe' });
  assert.equal(readFileSync(out, 'utf8'), `release_sha=${tagged}\n`);
  assert.equal(git(remote, 'rev-parse', 'main'), tagged);
  assert.equal(git(remote, 'rev-list', '--count', 'main'), '2');
  // Any ref other than main is refused before git is touched.
  assert.throws(
    () =>
      execFileSync(process.execPath, [SCRIPT, 'tag'], {
        cwd: dir,
        env: { ...env, GITHUB_REF: 'refs/heads/x' },
        stdio: 'pipe',
      }),
    (error) => /refs\/heads\/x/.test(String(error.stderr)),
  );
});

test('a package added after the latest tag joins the next version, no retry', () => {
  const result = plan({
    derived: 'minor',
    isPublished: (name) => name === A,
    existedAtTag: (_tag, pkg) => pkg.name === A,
  });
  assert.equal(result.retry, undefined);
  assert.equal(result.version, '0.4.0');
  assert.deepEqual(result.publish, [A, B]);
});

test('partial publish plus a new package retries only what existed at the tag', () => {
  const result = plan({
    packages: [
      { name: A, version: '0.3.1' },
      { name: B, version: '0.3.1' },
      { name: '@singleton-sd/c', version: '0.3.1' },
    ],
    isPublished: () => false,
    existedAtTag: (_tag, pkg) => pkg.name !== '@singleton-sd/c',
  });
  assert.equal(result.retry, true);
  assert.deepEqual(result.publish, [A, B]);
});

test('package.json ahead of the latest tag fails instead of going backwards', () => {
  assert.throws(
    () =>
      plan({
        packages: [
          { name: A, version: '0.5.0' },
          { name: B, version: '0.5.0' },
        ],
        derived: 'patch',
      }),
    /ahead of the latest tag v0\.3\.1/,
  );
});

test('a release-like subject cannot carry a version past the latest tag', () => {
  for (const headMessage of ['chore(release): prepare', 'chore(release): v0.5.0']) {
    assert.throws(
      () =>
        plan({
          headMessage,
          packages: [
            { name: A, version: '0.5.0' },
            { name: B, version: '0.5.0' },
          ],
        }),
      /ahead of the latest tag v0\.3\.1/,
    );
  }
  // With no tag at all it is still the first release.
  const first = plan({ tags: [], tagCommit: () => null, headMessage: 'chore(release): v0.3.1' });
  assert.equal(first.version, '0.3.1');
  assert.equal(first.needsTag, true);
});

test('dispatch with major or force_release on a finished release commit is honoured', () => {
  const head = { headMessage: 'chore(release): v0.3.1', eventName: 'workflow_dispatch' };
  const majorPlan = plan({ ...head, major: true });
  assert.equal(majorPlan.version, '1.0.0');
  assert.equal(majorPlan.needsBumpCommit, true);
  const forced = plan({ ...head, forceRelease: true });
  assert.equal(forced.version, '0.3.2');
  // The automatic push of the release commit stays a no-op.
  const pushed = plan({ headMessage: 'chore(release): v0.3.1', eventName: 'push', forceRelease: true });
  assert.equal(pushed.retry, true);
  assert.deepEqual(pushed.publish, []);
});

test('a retry that cannot honour a dispatch request reports it as pending', () => {
  const result = plan({
    eventName: 'workflow_dispatch',
    major: true,
    isPublished: (name) => name === A,
  });
  assert.equal(result.retry, true);
  assert.equal(result.pendingRequest, true);
  assert.deepEqual(result.publish, [B]);
  assert.equal(plan({ isPublished: (name) => name === A }).pendingRequest, undefined);
});

test('tag push is atomic: a rejected main leaves no tag on the remote', () => {
  const remote = mkdtempSync(path.join(tmpdir(), 'lib-release-remote-'));
  git(remote, 'init', '--bare', '-b', 'main');
  const dir = fixtureRepo();
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.invalid');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'feat: first');
  git(dir, 'remote', 'add', 'origin', remote);
  git(dir, 'push', 'origin', 'main');
  git(dir, 'fetch', 'origin');
  const sha = git(dir, 'rev-parse', 'HEAD');
  // Someone else advances main after the plan.
  const other = mkdtempSync(path.join(tmpdir(), 'lib-release-other-'));
  git(other, 'clone', remote, '.');
  git(other, 'config', 'user.email', 't@example.invalid');
  git(other, 'config', 'user.name', 'test');
  git(other, 'commit', '--allow-empty', '-m', 'fix: later');
  git(other, 'push', 'origin', 'main');
  const advanced = git(remote, 'rev-parse', 'main');
  assert.throws(() =>
    execFileSync(process.execPath, [SCRIPT, 'tag'], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        GITHUB_REF: 'refs/heads/main',
        PACKAGES: 'packages/a\npackages/b',
        VERSION: '0.2.0',
        TAG: 'v0.2.0',
        SOURCE_SHA: sha,
        NEEDS_BUMP_COMMIT: 'true',
      },
      stdio: 'pipe',
    }),
  );
  assert.equal(git(remote, 'rev-parse', 'main'), advanced);
  assert.equal(git(remote, 'tag', '--list', 'v0.2.0'), '');
});
