// Scenario tests for release-version.yml's semantic-release setup (.github#101).
// Each test builds a throwaway repo with a bare "origin" and runs real
// releases into it (no GitHub plugin, no network).
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, milestoneVersion, typeForTarget } from '../plugins/analyze.mjs';
import { notesConfig, notesLastRelease } from '../plugins/notes.mjs';
import {
  buildOptions,
  checkInputs,
  hardenGitEnv,
  isReleaseMilestone,
  milestoneQueueWarning,
  normalizeReleaseType,
  onlyReleaseCommitsSince,
  refuseCallerConfig,
} from '../run.mjs';
import { RELEASE_COMMITTER_EMAIL, allowedFiles } from '../../../scripts/release-version-push.mjs';
import { tempFolder } from './temp-folder.mjs';

const CHILD = new URL('./run-child.mjs', import.meta.url).pathname;
/**
 * Author and committer for a fixture commit. Passed through the environment,
 * not `-c user.*`: a GIT_COMMITTER_EMAIL exported by the caller would win
 * over `-c`, but this env always wins (.github#244).
 */
const identity = (name, email) => ({
  GIT_AUTHOR_NAME: name,
  GIT_AUTHOR_EMAIL: email,
  GIT_COMMITTER_NAME: name,
  GIT_COMMITTER_EMAIL: email,
});
const FIXTURE = identity('fixture', 'fixture@example.invalid');
/** git as `who` (an identity() object), whatever the caller's environment sets. */
const gitAs = (who, cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...who } }).trim();
const git = (cwd, ...args) => gitAs(FIXTURE, cwd, ...args);
const ENV = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  GIT_AUTHOR_NAME: 'fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  // As release-version.yml sets it, so release commits made here count as
  // the App's in the source_sha gate (.github#217).
  GIT_COMMITTER_NAME: 'singleton-release[bot]',
  GIT_COMMITTER_EMAIL: RELEASE_COMMITTER_EMAIL,
};
/** The singleton-release App as author and committer. */
const BOT = identity('singleton-release[bot]', RELEASE_COMMITTER_EMAIL);

function fixture({ tags = [] } = {}) {
  const dir = tempFolder('rv-test-');
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  git(dir, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  git(dir, 'clone', '--quiet', origin, work);
  git(work, 'config', 'user.name', 'fixture');
  git(work, 'config', 'user.email', 'fixture@example.invalid');
  git(work, 'checkout', '--quiet', '-b', 'main');
  writeFileSync(
    join(work, 'package.json'),
    `${JSON.stringify({ name: 'fixture', version: '0.0.0', private: true, scripts: { version: 'exit 1' } }, null, 2)}\n`,
  );
  commit(work, 'chore: init');
  for (const t of tags) git(work, 'tag', t);
  git(work, 'push', '--quiet', '--tags', 'origin', 'main');
  return { work, origin };
}

function commit(work, message) {
  writeFileSync(join(work, 'file.txt'), `${Date.now()} ${Math.random()}\n`);
  git(work, 'add', '-A');
  git(work, 'commit', '--quiet', '-m', message);
  git(work, 'push', '--quiet', 'origin', 'HEAD:main');
}

/** Run a release in a child process; resolves the result or rejects with the error messages. */
async function runChild(args) {
  const { spawnSync } = await import('node:child_process');
  // run() makes its throwaway copy in TMPDIR and leaves it there.
  const env = { ...process.env, TMPDIR: tempFolder('rv-tmp-') };
  const res = spawnSync(process.execPath, [CHILD, JSON.stringify({ env: ENV, ...args })], { encoding: 'utf8', env });
  const line = res.stdout.split('\n').find((l) => l.startsWith('RESULT ') || l.startsWith('ERROR '));
  if (!line) throw new Error(`no result from child: ${res.stderr}`);
  if (line.startsWith('ERROR ')) throw new Error(JSON.parse(line.slice(6)).join(' | '));
  // The child writes run()'s stdout to stderr (run-child.mjs).
  return { ...JSON.parse(line.slice(7)), log: res.stderr };
}

const release = (f, extra = {}) =>
  runChild({
    cwd: f.work,
    mode: 'release',
    github: false,
    ci: false,
    repositoryUrl: `file://${f.origin}`,
    ...extra,
  });

test('bare X.Y.Z tags from an earlier tool seed the next version; the seed is not pushed', async () => {
  const f = fixture({ tags: ['0.2.0'] });
  commit(f.work, 'fix: second');
  git(f.work, 'tag', '0.2.1');
  git(f.work, 'push', '--quiet', '--tags', 'origin', 'main');
  commit(f.work, 'feat: new asset');
  const out = await release(f);
  assert.deepEqual([out.released, out.version, out.tag], [true, '0.3.0', 'v0.3.0']);
  assert.equal(git(f.origin, 'tag', '--list', 'v0.2.1'), '');
  assert.equal(git(f.origin, 'tag', '--list', 'v0.3.0'), 'v0.3.0');
});

test('first release after bare tags links the compare page to the real bare tag (.github#191)', async () => {
  const f = fixture({ tags: ['0.2.1'] });
  commit(f.work, 'fix: after release-it');
  const exportDir = tempFolder('rv-export-');
  const out = await runChild({
    cwd: f.work,
    mode: 'local',
    exportDir,
    repositoryUrl: 'https://github.com/singleton-sd/demo-app',
  });
  assert.equal(out.tag, 'v0.2.2');
  const notes = readFileSync(join(exportDir, 'notes.md'), 'utf8');
  assert.match(notes, /https:\/\/github\.com\/singleton-sd\/demo-app\/compare\/0\.2\.1\.\.\.v0\.2\.2\)/);
  assert.doesNotMatch(notes, /compare\/v0\.2\.1/);
});

test('first release with no tags links to the commit list, not compare/v0.0.0 (.github#268)', async () => {
  const f = fixture();
  commit(f.work, 'feat: first feature');
  const exportDir = tempFolder('rv-export-');
  const out = await runChild({
    cwd: f.work,
    mode: 'local',
    exportDir,
    repositoryUrl: 'https://github.com/singleton-sd/demo-app',
  });
  assert.equal(out.tag, 'v0.1.0');
  const notes = readFileSync(join(exportDir, 'notes.md'), 'utf8');
  assert.match(notes, /\[0\.1\.0\]\(https:\/\/github\.com\/singleton-sd\/demo-app\/commits\/v0\.1\.0\)/);
  assert.doesNotMatch(notes, /v0\.0\.0/);
  assert.doesNotMatch(notes, /\/compare\//);
});

test('notesConfig changes the link only for the root seed', () => {
  const root = { gitTag: 'v0.0.0', version: '0.0.0' };
  const rootEnv = { RELEASE_SEED_TAG: 'v0.0.0', RELEASE_NOTES_PREVIOUS_TAG: '' };
  const base = { preset: 'conventionalcommits' };
  assert.equal(
    notesConfig(base, root, rootEnv).presetConfig.compareUrlFormat,
    '{{host}}/{{owner}}/{{repository}}/commits/{{currentTag}}',
  );
  assert.equal(notesConfig(base, root, rootEnv).preset, 'conventionalcommits');
  // A bare-tag seed keeps its compare link (.github#191), a real tag too.
  assert.equal(notesConfig(base, { gitTag: 'v0.2.1' }, { RELEASE_SEED_TAG: 'v0.2.1', RELEASE_NOTES_PREVIOUS_TAG: '0.2.1' }), base);
  assert.equal(notesConfig(base, { gitTag: 'v1.0.0' }, rootEnv), base);
  assert.equal(notesConfig(base, root, {}), base);
});

test('notesLastRelease swaps only the local seed tag', () => {
  const env = { RELEASE_SEED_TAG: 'v0.2.1', RELEASE_NOTES_PREVIOUS_TAG: '0.2.1' };
  assert.deepEqual(notesLastRelease({ gitTag: 'v0.2.1', version: '0.2.1' }, env), { gitTag: '0.2.1', version: '0.2.1' });
  const real = { gitTag: 'v1.0.0', version: '1.0.0' };
  assert.equal(notesLastRelease(real, env), real);
  assert.equal(notesLastRelease(real, {}), real);
  const root = { gitTag: 'v0.0.0', version: '0.0.0' };
  assert.equal(notesLastRelease(root, { RELEASE_SEED_TAG: 'v0.0.0', RELEASE_NOTES_PREVIOUS_TAG: '' }), root);
  assert.deepEqual(notesLastRelease(undefined, env), {});
});

test('source_sha: only the built commit is released (.github#196)', async () => {
  const f = fixture({ tags: ['v1.0.0'] });
  commit(f.work, 'fix: built');
  const built = git(f.work, 'rev-parse', 'HEAD');
  commit(f.work, 'fix: merged after the build');
  const head = git(f.origin, 'rev-parse', 'main');
  const skipped = await release(f, { expectedSourceSha: built });
  assert.equal(skipped.released, false);
  assert.equal(git(f.origin, 'rev-parse', 'main'), head);
  assert.equal(git(f.origin, 'tag', '--list'), 'v1.0.0');
  const out = await release(f, { expectedSourceSha: head });
  assert.deepEqual([out.released, out.tag, out.sourceSha], [true, 'v1.0.1', head]);
  await assert.rejects(release(f, { expectedSourceSha: 'main' }), /source_sha must be a full commit SHA/);
});

test('source_sha: a tip moved only by release commits still releases (.github#196)', async () => {
  const f = fixture({ tags: ['v1.0.0'] });
  commit(f.work, 'fix: built');
  const built = git(f.work, 'rev-parse', 'HEAD');
  const releaseCommit = (subject, tag, file = 'CHANGELOG.md') => {
    writeFileSync(join(f.work, file), `${subject}\n`);
    git(f.work, 'add', '-A');
    gitAs(BOT, f.work, 'commit', '--quiet', '-m', subject);
    if (tag) git(f.work, 'tag', tag);
    git(f.work, 'push', '--quiet', '--tags', 'origin', 'HEAD:main');
  };
  releaseCommit('chore(release): v1.0.1 [skip ci]', 'v1.0.1');
  const out = await release(f, { expectedSourceSha: built, releaseType: 'patch' });
  assert.deepEqual([out.released, out.tag], [true, 'v1.0.2']);
  git(f.work, 'pull', '--quiet', '--tags', 'origin', 'main');
  // v1.0.2 is a real release commit (package.json version and CHANGELOG.md).
  const again = await release(f, { expectedSourceSha: built, releaseType: 'patch' });
  assert.deepEqual([again.released, again.tag], [true, 'v1.0.3']);
  git(f.work, 'pull', '--quiet', '--tags', 'origin', 'main');
  const ok = git(f.work, 'rev-parse', 'HEAD');
  const tipMoved = /branch tip/;
  releaseCommit('chore(release): v9.9.9 [skip ci]', '');
  await assert.rejects(release(f, { expectedSourceSha: ok, releaseType: 'patch' }), tipMoved, 'untagged look-alike');
  git(f.work, 'reset', '--quiet', '--hard', ok);
  git(f.work, 'push', '--quiet', '--force', 'origin', 'HEAD:main');
  releaseCommit('chore(release): v9.9.8 [skip ci]', 'v9.9.8-hotfix');
  await assert.rejects(release(f, { expectedSourceSha: ok, releaseType: 'patch' }), tipMoved, 'tag is not the subject tag');
  git(f.work, 'reset', '--quiet', '--hard', ok);
  git(f.work, 'push', '--quiet', '--force', 'origin', 'HEAD:main');
  releaseCommit('chore(release): v9.9.7 [skip ci]', 'v9.9.7', 'src.js');
  await assert.rejects(release(f, { expectedSourceSha: ok, releaseType: 'patch' }), tipMoved, 'code change in a release commit');
  git(f.work, 'reset', '--quiet', '--hard', ok);
  git(f.work, 'push', '--quiet', '--force', 'origin', 'HEAD:main');
  mkdirSync(join(f.work, 'test'), { recursive: true });
  writeFileSync(join(f.work, 'test/CHANGELOG.md'), 'fixture\n');
  releaseCommit('chore(release): v9.9.5 [skip ci]', 'v9.9.5');
  await assert.rejects(release(f, { expectedSourceSha: ok, releaseType: 'patch' }), tipMoved, 'files in two directories');
  for (const [name, edit] of [
    ['a dependency in package.json', (pkg) => ({ ...pkg, version: '9.9.6', dependencies: { x: '1.0.0' } })],
    ['a new package.json', null],
    ['a version bump with no CHANGELOG.md', (pkg) => ({ ...pkg, version: '9.9.6' })],
  ]) {
    git(f.work, 'reset', '--quiet', '--hard', ok);
    git(f.work, 'push', '--quiet', '--force', 'origin', 'HEAD:main');
    const file = edit ? 'package.json' : 'packages/x/package.json';
    mkdirSync(join(f.work, 'packages/x'), { recursive: true });
    const pkg = JSON.parse(readFileSync(join(f.work, 'package.json'), 'utf8'));
    writeFileSync(join(f.work, file), JSON.stringify(edit ? edit(pkg) : { name: 'x', version: '9.9.6' }));
    git(f.work, 'add', '-A');
    gitAs(BOT, f.work, 'commit', '--quiet', '-m', 'chore(release): v9.9.6 [skip ci]');
    git(f.work, 'tag', '-f', 'v9.9.6');
    git(f.work, 'push', '--quiet', '--force', '--tags', 'origin', 'HEAD:main');
    await assert.rejects(release(f, { expectedSourceSha: ok, releaseType: 'patch' }), tipMoved, name);
  }
});

/**
 * A repo with a built commit, then one release-looking commit on top, for
 * onlyReleaseCommitsSince. `wd` holds package.json and CHANGELOG.md.
 */
function gateFixture({ wd = '.', tag = 'v1.0.1', committer = BOT, extraFile = '' } = {}) {
  const dir = tempFolder('rv-gate-');
  git(dir, 'init', '--quiet', '--initial-branch=main');
  const base = join(dir, wd);
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, 'package.json'), `${JSON.stringify({ name: 'x', version: '1.0.0' }, null, 2)}\n`);
  writeFileSync(join(base, 'CHANGELOG.md'), '# Changelog\n');
  writeFileSync(join(dir, 'src.js'), 'code\n');
  git(dir, 'add', '-A');
  gitAs(BOT, dir, 'commit', '--quiet', '-m', 'fix: built');
  const built = git(dir, 'rev-parse', 'HEAD');
  const version = tag.replace(/^.*v/, '');
  writeFileSync(join(base, 'package.json'), `${JSON.stringify({ name: 'x', version }, null, 2)}\n`);
  writeFileSync(join(base, 'CHANGELOG.md'), `# Changelog\n\n## ${version}\n`);
  if (extraFile) writeFileSync(join(dir, extraFile), 'changed\n');
  git(dir, 'add', '-A');
  gitAs(committer, dir, 'commit', '--quiet', '-m', `chore(release): ${tag} [skip ci]`);
  git(dir, 'tag', tag);
  return { dir, built };
}

test('source_sha gate: release commits under quoted or control-character paths count (.github#232)', () => {
  for (const wd of ['packages/a"b', 'packages/a\\b', 'packages/tab\there', 'packages/new\nline', 'packages/marqué']) {
    const { dir, built } = gateFixture({ wd, tag: 'web-v1.0.1' });
    assert.equal(onlyReleaseCommitsSince(dir, built, { tagPrefix: 'web-v', workingDirectory: wd }), true, JSON.stringify(wd));
  }
  // A file outside the package next to such a path still fails closed.
  const { dir, built } = gateFixture({ wd: 'packages/a"b', tag: 'web-v1.0.1', extraFile: 'x"\ty.js' });
  assert.equal(onlyReleaseCommitsSince(dir, built, { tagPrefix: 'web-v', workingDirectory: 'packages/a"b' }), false);
});

test('source_sha gate: only singleton-release commits count (.github#217)', () => {
  const ok = gateFixture();
  assert.equal(onlyReleaseCommitsSince(ok.dir, ok.built), true);
  // The App as author but GitHub as committer (a rebase or squash merge of a PR).
  const merged = gateFixture({
    committer: { ...BOT, GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: 'noreply@github.com' },
  });
  assert.equal(onlyReleaseCommitsSince(merged.dir, merged.built), false);
  const person = gateFixture({ committer: identity('someone', 'someone@example.invalid') });
  assert.equal(onlyReleaseCommitsSince(person.dir, person.built), false);
});

test('source_sha gate and buildOptions: a non-normalised working_directory (.github#245)', () => {
  const { dir, built } = gateFixture({ wd: 'packages/web', tag: 'web-v1.0.1' });
  for (const workingDirectory of ['packages//web', 'packages/./web', './packages/web/', 'packages/web//']) {
    assert.equal(onlyReleaseCommitsSince(dir, built, { tagPrefix: 'web-v', workingDirectory }), true, workingDirectory);
    for (const bumpPackageJson of [true, false]) {
      const opts = buildOptions({ branch: 'main', tagPrefix: 'web-v', workingDirectory, bumpPackageJson, repositoryUrl: 'file:///x', github: false });
      const plugin = (name) => opts.plugins.find(([p]) => p === name)?.[1];
      // semantic-release commits exactly the files push-job verify and the gate allow.
      assert.deepEqual(plugin('@semantic-release/git').assets, allowedFiles({ workingDirectory: 'packages/web', bumpPackageJson }));
      assert.equal(plugin('@semantic-release/changelog').changelogFile, 'packages/web/CHANGELOG.md');
      if (bumpPackageJson) assert.equal(plugin('@semantic-release/npm').pkgRoot, 'packages/web');
    }
  }
  const root = buildOptions({ branch: 'main', tagPrefix: 'v', workingDirectory: './', bumpPackageJson: true, repositoryUrl: 'file:///x', github: false });
  assert.deepEqual(root.plugins.find(([p]) => p === '@semantic-release/git')[1].assets, allowedFiles({ workingDirectory: '.', bumpPackageJson: true }));
});

test('source_sha gate: another package or tag prefix does not count (.github#217)', () => {
  const sibling = gateFixture({ wd: 'packages/web', tag: 'web-v2.0.0' });
  assert.equal(onlyReleaseCommitsSince(sibling.dir, sibling.built, { tagPrefix: 'web-v', workingDirectory: 'packages/web' }), true);
  // This run releases the root package (tag prefix v): the sibling's release does not count.
  assert.equal(onlyReleaseCommitsSince(sibling.dir, sibling.built), false);
  // Same directory, another tag prefix.
  assert.equal(onlyReleaseCommitsSince(sibling.dir, sibling.built, { tagPrefix: 'api-v', workingDirectory: 'packages/web' }), false);
  // Same tag prefix, another directory.
  assert.equal(onlyReleaseCommitsSince(sibling.dir, sibling.built, { tagPrefix: 'web-v', workingDirectory: 'packages/api' }), false);
  // bump_package_json false: only CHANGELOG.md may change, so a package.json bump does not count.
  assert.equal(
    onlyReleaseCommitsSince(sibling.dir, sibling.built, { tagPrefix: 'web-v', workingDirectory: 'packages/web', bumpPackageJson: false }),
    false,
  );
});

test('source_sha: a moved tip fails a milestone or forced release instead of dropping it (.github#196)', async () => {
  const f = fixture({ tags: ['v1.0.0'] });
  commit(f.work, 'feat!: built');
  const built = git(f.work, 'rev-parse', 'HEAD');
  commit(f.work, 'fix: merged after the build');
  await assert.rejects(release(f, { expectedSourceSha: built, milestoneTitle: 'v2.0.0' }), /milestone "v2\.0\.0".*new manual run/);
  await assert.rejects(release(f, { expectedSourceSha: built, releaseType: 'major' }), /release_type major.*re-close the milestone/);
  assert.equal((await release(f, { expectedSourceSha: built, releaseType: 'auto' })).released, false);
  assert.equal(git(f.origin, 'tag', '--list'), 'v1.0.0');
  git(f.work, 'tag', 'v1.5.0', built);
  git(f.work, 'push', '--quiet', '--tags', 'origin');
  assert.equal((await release(f, { expectedSourceSha: built, milestoneTitle: 'v1.5.0 - done' })).released, false, 're-closed released milestone stays a no-op');
  // A malformed title is not a release of v1.5.0: it still fails, as analyze.mjs would.
  await assert.rejects(release(f, { expectedSourceSha: built, milestoneTitle: 'v1.5.0rc' }), /branch tip/);
});

test('bare tags are ignored once a v tag exists', async () => {
  const f = fixture({ tags: ['9.9.9', 'v0.1.0'] });
  commit(f.work, 'fix: a bug');
  const out = await release(f);
  assert.equal(out.version, '0.1.1');
});

test('first fix release starts at 0.0.1, bumps package.json, never runs lifecycle scripts', async () => {
  const f = fixture();
  commit(f.work, 'fix: a bug');
  const out = await release(f);
  assert.deepEqual([out.released, out.version, out.tag], [true, '0.0.1', 'v0.0.1']);
  assert.equal(git(f.origin, 'log', '-1', '--format=%s', 'main'), 'chore(release): v0.0.1 [skip ci]');
  assert.equal(JSON.parse(git(f.origin, 'show', 'main:package.json')).version, '0.0.1');
  assert.match(git(f.origin, 'show', 'main:CHANGELOG.md'), /^# Changelog\n\n## .*0\.0\.1/);
  assert.equal(git(f.origin, 'tag', '--list', 'v0.0.0'), '', 'seed tag must not be pushed');
  assert.equal(git(f.origin, 'rev-parse', 'v0.0.1^{commit}'), git(f.origin, 'rev-parse', 'main'));
});

test('fix after a release is a patch; feat is a minor', async () => {
  const f = fixture({ tags: ['v1.2.3'] });
  commit(f.work, 'fix(api): handle null');
  assert.equal((await release(f)).version, '1.2.4');
  git(f.work, 'pull', '--quiet', '--tags', 'origin', 'main');
  commit(f.work, 'feat: new thing');
  assert.equal((await release(f)).version, '1.3.0');
});

test('checkout git hooks and husky never run while releasing', async () => {
  const f = fixture({ tags: ['v1.0.0'] });
  commit(f.work, 'fix: z');
  const marker = join(f.work, '..', 'hook-ran');
  const hook = `#!/bin/sh\necho ran > "${marker}"\nexit 1\n`;
  for (const name of ['pre-commit', 'commit-msg', 'pre-push', 'reference-transaction']) {
    writeFileSync(join(f.work, '.git', 'hooks', name), hook);
    chmodSync(join(f.work, '.git', 'hooks', name), 0o755);
  }
  mkdirSync(join(f.work, '.husky'));
  writeFileSync(join(f.work, '.husky', 'commit-msg'), hook);
  chmodSync(join(f.work, '.husky', 'commit-msg'), 0o755);
  git(f.work, 'config', 'core.hooksPath', '.husky');
  assert.equal((await release(f)).version, '1.0.1');
  assert.throws(() => readFileSync(marker), /ENOENT/);
});

test('hardenGitEnv appends to existing GIT_CONFIG entries', () => {
  const env = hardenGitEnv({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' });
  assert.equal(env.GIT_CONFIG_COUNT, '3');
  assert.equal(env.GIT_CONFIG_KEY_0, 'a.b');
  assert.equal(env.GIT_CONFIG_KEY_1, 'core.hooksPath');
  assert.equal(env.GIT_CONFIG_VALUE_1, '/dev/null');
  assert.equal(env.GIT_CONFIG_KEY_2, 'core.fsmonitor');
  assert.equal(env.HUSKY, '0');
});

test('an existing CHANGELOG keeps its history under the new section', async () => {
  const f = fixture({ tags: ['v1.0.0'] });
  writeFileSync(join(f.work, 'CHANGELOG.md'), '# Changelog\n\n## 1.0.0\n\n- first\n');
  commit(f.work, 'feat: second');
  await release(f);
  const log = git(f.origin, 'show', 'main:CHANGELOG.md');
  assert.match(log, /^# Changelog\n\n## .*1\.1\.0[\s\S]*## 1\.0\.0\n\n- first/);
  assert.equal(log.match(/^# Changelog/gm).length, 1);
});

test('docs-only commits release nothing', async () => {
  const f = fixture({ tags: ['v1.0.0'] });
  commit(f.work, 'docs: readme');
  const out = await release(f);
  assert.equal(out.released, false);
  assert.equal(git(f.origin, 'tag', '--list'), 'v1.0.0');
});

test('a breaking commit fails without a milestone or release_type major', async () => {
  const f = fixture({ tags: ['v1.0.0'] });
  commit(f.work, 'feat!: drop the old API');
  await assert.rejects(release(f), /Majors are never automatic/);
  assert.equal(git(f.origin, 'tag', '--list'), 'v1.0.0');
});

// .github#268: backing out a merged feat! (docs/release.md). The
// conventionalcommits parser matches a revert on header AND hash
// (revertCorrespondence), so both must name the feat! commit.
test('git revert of a feat! (message kept) unblocks the release', async () => {
  const f = fixture({ tags: ['v1.0.0'] });
  commit(f.work, 'feat!: drop the old API (#12)');
  const breaking = git(f.work, 'rev-parse', 'HEAD');
  git(f.work, 'revert', '--no-edit', breaking);
  git(f.work, 'push', '--quiet', 'origin', 'HEAD:main');
  assert.match(git(f.work, 'log', '-1', '--format=%B'), new RegExp(`^Revert "feat!: drop the old API \\(#12\\)"\n\nThis reverts commit ${breaking}\\.`));
  commit(f.work, 'fix: a bug');
  assert.equal((await release(f)).version, '1.0.1');
});

test('a squash-merged revert (title + " (#N)") still fails: the header no longer matches', async () => {
  const f = fixture({ tags: ['v1.0.0'] });
  commit(f.work, 'feat!: drop the old API (#12)');
  const breaking = git(f.work, 'rev-parse', 'HEAD');
  commit(f.work, `Revert "feat!: drop the old API (#12)" (#13)\n\nThis reverts commit ${breaking}.`);
  commit(f.work, 'fix: a bug');
  await assert.rejects(release(f), /needs a major release/);
});

test('a revert with a retyped header still fails, even when it names the SHA', async () => {
  const f = fixture({ tags: ['v1.0.0'] });
  commit(f.work, 'feat!: drop the old API');
  const breaking = git(f.work, 'rev-parse', 'HEAD');
  commit(f.work, `revert: drop the old API\n\nThis reverts commit ${breaking}.`);
  commit(f.work, 'fix: a bug');
  await assert.rejects(release(f), /needs a major release/);
});

test('a revert with a 12-character SHA still fails: the hash must match in full', async () => {
  const f = fixture({ tags: ['v1.0.0'] });
  commit(f.work, 'feat!: drop the old API');
  const breaking = git(f.work, 'rev-parse', 'HEAD');
  commit(f.work, `Revert "feat!: drop the old API"\n\nThis reverts commit ${breaking.slice(0, 12)}.`);
  commit(f.work, 'fix: a bug');
  await assert.rejects(release(f), /needs a major release/);
});

test('a revert PR with an extra commit, landed with a merge commit, still cancels', async () => {
  const f = fixture({ tags: ['v1.0.0'] });
  commit(f.work, 'feat!: drop the old API');
  const breaking = git(f.work, 'rev-parse', 'HEAD');
  // Later than the feat!, as on GitHub: the reverted-commits filter reads
  // newest first and drops only a commit listed after its revert, and every
  // fixture commit otherwise shares one second.
  const later = (n) => {
    const at = `${Math.floor(Date.now() / 1000) + 60 * n} +0000`;
    return { ...FIXTURE, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at };
  };
  git(f.work, 'checkout', '--quiet', '-b', 'undo');
  gitAs(later(1), f.work, 'revert', '--no-edit', breaking);
  writeFileSync(join(f.work, 'extra.txt'), 'x\n');
  git(f.work, 'add', '-A');
  gitAs(later(2), f.work, 'commit', '--quiet', '-m', 'fix: undo x');
  git(f.work, 'checkout', '--quiet', 'main');
  gitAs(later(3), f.work, 'merge', '--quiet', '--no-ff', '-m', 'Merge pull request #13 from singleton-sd/undo', 'undo');
  git(f.work, 'push', '--quiet', 'origin', 'HEAD:main');
  assert.equal((await release(f)).version, '1.0.1');
});

test('a typed revert: <header> with the full SHA unblocks the release', async () => {
  const f = fixture({ tags: ['v1.0.0'] });
  commit(f.work, 'feat!: drop the old API');
  const breaking = git(f.work, 'rev-parse', 'HEAD');
  commit(f.work, `revert: feat!: drop the old API\n\nThis reverts commit ${breaking}.`);
  commit(f.work, 'fix: a bug');
  assert.equal((await release(f)).version, '1.0.1');
});

test('reverting the merge commit of a merge-committed feat! PR still fails: the feat! commit is not named', async () => {
  const f = fixture({ tags: ['v1.0.0'] });
  git(f.work, 'checkout', '--quiet', '-b', 'topic');
  writeFileSync(join(f.work, 'topic.txt'), 'x\n');
  git(f.work, 'add', '-A');
  git(f.work, 'commit', '--quiet', '-m', 'feat!: drop the old API');
  git(f.work, 'checkout', '--quiet', 'main');
  git(f.work, 'merge', '--quiet', '--no-ff', '-m', 'Merge pull request #12 from singleton-sd/topic', 'topic');
  const merge = git(f.work, 'rev-parse', 'HEAD');
  git(f.work, 'revert', '--no-edit', '-m', '1', merge);
  git(f.work, 'push', '--quiet', 'origin', 'HEAD:main');
  assert.match(git(f.work, 'log', '-1', '--format=%B'), new RegExp(`This reverts commit ${merge}, reversing`));
  commit(f.work, 'fix: a bug');
  await assert.rejects(release(f), /needs a major release/);
});

// The doc's own "find the breaking commit" lines, run in a fixture.
test("docs/release.md's breaking-commit search starts at the last release tag, not a prerelease tag", () => {
  const doc = readFileSync(new URL('../../../docs/release.md', import.meta.url), 'utf8');
  const block = doc.split('### Backing out a breaking change')[1].split('```bash\n')[1].split('```')[0];
  const lines = block.split('\n').filter((l) => /^(range=|git log )/.test(l));
  assert.equal(lines.length, 2, block);
  const f = fixture({ tags: ['v1.0.0'] });
  commit(f.work, 'feat!: drop the old API');
  const breaking = git(f.work, 'rev-parse', 'HEAD');
  git(f.work, 'tag', 'v2.0.0-rc.1');
  commit(f.work, 'fix: a bug');
  const out = execFileSync('bash', ['-euo', 'pipefail', '-c', lines.join('\n')], { cwd: f.work, encoding: 'utf8' });
  assert.equal(out.trim(), `${breaking} feat!: drop the old API`);
});

test('once the major is tagged, a revert of its feat! ships as a patch on that major', async () => {
  const f = fixture({ tags: ['v1.0.0'] });
  commit(f.work, 'feat!: drop the old API');
  const breaking = git(f.work, 'rev-parse', 'HEAD');
  assert.equal((await release(f, { releaseType: 'major' })).version, '2.0.0');
  git(f.work, 'pull', '--quiet', '--no-rebase', 'origin', 'main');
  git(f.work, 'revert', '--no-edit', breaking);
  git(f.work, 'push', '--quiet', 'origin', 'HEAD:main');
  assert.equal((await release(f)).version, '2.0.1');
});

test('release_type major forces the major', async () => {
  const f = fixture({ tags: ['v1.0.0'] });
  commit(f.work, 'feat!: drop the old API');
  assert.equal((await release(f, { releaseType: 'major' })).version, '2.0.0');
});

test('a milestone named after the next major releases it, even with only fix commits', async () => {
  const f = fixture({ tags: ['v0.4.2'] });
  commit(f.work, 'fix: last fix');
  const out = await release(f, { milestoneTitle: 'v1.0.0 \u2013 MVP' });
  assert.equal(out.tag, 'v1.0.0');
});

test('a bad milestone title fails and tags nothing', async () => {
  const f = fixture({ tags: ['v0.4.2'] });
  commit(f.work, 'fix: x');
  await assert.rejects(release(f, { milestoneTitle: 'v0.5' }), /must start with the version/);
  await assert.rejects(release(f, { milestoneTitle: 'v1.2.3x polish' }), /must start with the version/);
  await assert.rejects(release(f, { milestoneTitle: 'v0.6.0 skip' }), /skips versions/);
  await assert.rejects(release(f, { milestoneTitle: 'v0.4.1 lower' }), /not higher/);
  assert.equal(git(f.origin, 'tag', '--list'), 'v0.4.2');
});

test('closing a milestone not named v<version> is a clean no-op', async () => {
  const f = fixture({ tags: ['v0.4.2'] });
  commit(f.work, 'feat: would be a minor');
  const head = git(f.origin, 'rev-parse', 'main');
  for (const title of ['Visual polish', 'MVP', '1.0.0 polish', ' sprint 3 ']) {
    const out = await release(f, { milestoneTitle: title });
    assert.deepEqual([out.released, out.version, out.tag], [false, '', '']);
  }
  assert.equal(git(f.origin, 'tag', '--list'), 'v0.4.2');
  assert.equal(git(f.origin, 'rev-parse', 'main'), head);
});

// .github#328, .github#307: the documented callers' group keeps "V2 ..." and
// " Visual polish" in the release queue, and runs "\tv1.2.0" outside it.
test('a milestone the caller group misfiles warns', async () => {
  const f = fixture({ tags: ['v0.4.2'] });
  commit(f.work, 'feat: would be a minor');
  for (const title of ['V2 roadmap', 'V1.2.0', ' Visual polish']) {
    const out = await release(f, { milestoneTitle: title, eventName: 'milestone' });
    assert.equal(out.released, false, title);
    assert.match(out.log, /::warning::Milestone ".*" joined the release queue but is not a release milestone/, title);
  }
  for (const title of ['Visual polish', 'vNext']) {
    assert.doesNotMatch((await release(f, { milestoneTitle: title, eventName: 'milestone' })).log, /::warning::/, title);
  }
  // Push and dispatch runs are always in the queue, whatever milestone_title says.
  for (const eventName of ['push', 'workflow_dispatch', '']) {
    assert.doesNotMatch((await release(f, { milestoneTitle: 'V2 roadmap', eventName })).log, /::warning::/, eventName);
  }
  const out = await release(f, { milestoneTitle: '\tv0.5.0', eventName: 'milestone' });
  assert.equal(out.version, '0.5.0');
  assert.match(out.log, /::warning::Milestone "\\u0009v0\.5\.0" releases, but .* outside the release queue/);
});

test('milestoneQueueWarning matches the caller group', () => {
  const queued = (t) => milestoneQueueWarning(t).includes('joined the release queue');
  const outside = (t) => milestoneQueueWarning(t).includes('outside the release queue');
  for (const t of ['', 'v1.2.0', ' v1.2.0', '  v1', 'Visual polish', 'vNext', 'version 2', '1.2.0']) assert.equal(milestoneQueueWarning(t), '', JSON.stringify(t));
  for (const t of ['V1', 'V2 roadmap', ' Visual polish', ' V1']) assert.ok(queued(t), JSON.stringify(t));
  for (const t of ['\tv1.2.0', '\u00a0v1.2.0', '\nv1']) assert.ok(outside(t), JSON.stringify(t));
  assert.ok(!milestoneQueueWarning('V2\r\n::stop-commands::x').includes('\n::'), 'title is escaped');
  // % is encoded, so the runner shows the title as typed.
  assert.match(milestoneQueueWarning('V2 50%25 done'), /"V2 50%2525 done"/);
});

test('release_type auto lets commit types decide', async () => {
  const f = fixture({ tags: ['v0.4.2'] });
  commit(f.work, 'fix: x');
  assert.equal((await release(f, { releaseType: 'auto' })).tag, 'v0.4.3');
});

test('re-running after a release, or re-closing a released milestone, is a no-op', async () => {
  const f = fixture({ tags: ['v0.1.0'] });
  commit(f.work, 'feat: a');
  assert.equal((await release(f, { milestoneTitle: 'v0.2.0 - a' })).version, '0.2.0');
  git(f.work, 'pull', '--quiet', '--tags', 'origin', 'main');
  const head = git(f.origin, 'rev-parse', 'main');
  assert.equal((await release(f)).released, false);
  assert.equal((await release(f, { milestoneTitle: 'v0.2.0 - a' })).released, false);
  assert.equal(git(f.origin, 'rev-parse', 'main'), head);
});

test('local mode releases into a throwaway copy and leaves origin alone', async () => {
  const f = fixture({ tags: ['v1.0.0'] });
  commit(f.work, 'feat: z');
  const before = git(f.origin, 'rev-parse', 'main');
  const out = await runChild({ cwd: f.work, mode: 'local' });
  assert.equal(out.version, '1.1.0');
  assert.equal(git(f.origin, 'rev-parse', 'main'), before);
  assert.equal(git(f.origin, 'tag', '--list'), 'v1.0.0');
});

test('local mode with exportDir bundles the release; the push job pushes it untouched by npm', async () => {
  const f = fixture({ tags: ['v1.0.0'] });
  commit(f.work, 'fix: y');
  const sourceSha = git(f.work, 'rev-parse', 'HEAD');
  const exportDir = tempFolder('rv-export-');
  const out = await runChild({
    cwd: f.work,
    mode: 'local',
    exportDir,
    repositoryUrl: 'https://github.com/singleton-sd/demo-app',
  });
  assert.equal(out.tag, 'v1.0.1');
  assert.equal(out.sourceSha, sourceSha);
  assert.match(out.releaseSha, /^[0-9a-f]{40}$/);
  const notes = readFileSync(join(exportDir, 'notes.md'), 'utf8');
  assert.match(notes, /https:\/\/github\.com\/singleton-sd\/demo-app\/(compare|commit)\//);
  assert.doesNotMatch(notes, /file:/);
  const { makeGit, push, readInputs } = await import('../../../scripts/release-version-push.mjs');
  const env = {
    BUNDLE: join(exportDir, 'release.bundle'),
    SOURCE_SHA: sourceSha,
    RELEASE_SHA: out.releaseSha,
    VERSION: out.version,
    TAG: out.tag,
    TAG_PREFIX: 'v',
    DEFAULT_BRANCH: 'main',
    GITHUB_REF: 'refs/heads/main',
  };
  const log = console.log;
  console.log = () => {};
  try {
    assert.deepEqual(push(readInputs(env), makeGit(f.work, ENV), env), { pushed: true });
  } finally {
    console.log = log;
  }
  assert.equal(git(f.origin, 'rev-parse', 'main'), out.releaseSha);
  assert.equal(git(f.origin, 'rev-parse', 'v1.0.1'), out.releaseSha);
  assert.equal(JSON.parse(git(f.origin, 'show', 'main:package.json')).version, '1.0.1');
  assert.doesNotMatch(git(f.origin, 'show', 'main:CHANGELOG.md'), /file:/);
});

test('a fixture tag prefix ignores other tags', async () => {
  const f = fixture({ tags: ['v1.16.5'] });
  commit(f.work, 'feat: z');
  const out = await release(f, { tagPrefix: 'rv-fixture-v' });
  assert.equal(out.tag, 'rv-fixture-v0.1.0');
});

test('caller release config is refused', () => {
  const f = fixture();
  writeFileSync(join(f.work, '.releaserc.json'), '{}');
  assert.throws(() => refuseCallerConfig(f.work, '.'), /owns the semantic-release config/);
  const g = fixture();
  const pkg = JSON.parse(readFileSync(join(g.work, 'package.json'), 'utf8'));
  writeFileSync(join(g.work, 'package.json'), JSON.stringify({ ...pkg, release: { branches: ['x'] } }));
  assert.throws(() => refuseCallerConfig(g.work, '.'), /"release" key/);
  for (const name of ['.config/releaserc.json', 'release.config.ts']) {
    const h = fixture();
    mkdirSync(join(h.work, '.config'), { recursive: true });
    writeFileSync(join(h.work, name), '{}');
    assert.throws(() => refuseCallerConfig(h.work, '.'), new RegExp(name.replace('.', '\\.')));
  }
});

test('input checks', () => {
  assert.throws(() => checkInputs({ tagPrefix: 'x', workingDirectory: '.', releaseType: '' }));
  assert.throws(() => checkInputs({ tagPrefix: 'v', workingDirectory: '../up', releaseType: '' }));
  assert.throws(() => checkInputs({ tagPrefix: 'v', workingDirectory: '.', releaseType: 'huge' }));
  checkInputs({ tagPrefix: 'lib-v', workingDirectory: 'packages/a', releaseType: 'minor' });
  checkInputs({ tagPrefix: 'v', workingDirectory: '.', releaseType: 'auto' });
  assert.equal(normalizeReleaseType('auto'), '');
  assert.equal(normalizeReleaseType('major'), 'major');
  assert.equal(isReleaseMilestone('v1.0.0 - MVP'), true);
  assert.equal(isReleaseMilestone('v1'), true);
  assert.equal(isReleaseMilestone('Visual polish'), false);
  assert.equal(isReleaseMilestone('version 2'), false);
});

test('decide and milestone parsing', () => {
  assert.equal(milestoneVersion('v1.2.3 - x'), '1.2.3');
  assert.equal(milestoneVersion('v1.2.3'), '1.2.3');
  assert.throws(() => milestoneVersion('1.2.3'));
  assert.throws(() => milestoneVersion('v1.2.3x'));
  assert.equal(typeForTarget(null, '0.1.0'), 'minor');
  assert.equal(typeForTarget('0.9.9', '1.0.0'), 'major');
  const none = () => false;
  assert.throws(() => decide({ computed: 'major', milestoneTitle: 'v0.5.0', last: '0.4.0', tagExists: none }), /breaking/);
  assert.equal(decide({ computed: null, forceType: 'patch', last: '1.0.0', tagExists: none }).type, 'patch');
  assert.equal(decide({ computed: null, last: '1.0.0', tagExists: none }).type, null);
});
