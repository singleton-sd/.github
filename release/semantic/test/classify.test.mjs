// lib-publish's plan step: semantic-release commit-analyzer classification
// and release notes (.github#101).
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNode, capNotes, classify, commitsSince, latestTag, NOTES_LIMIT, notes } from '../classify.mjs';
import { tempFolder } from './temp-folder.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function repo(tags = []) {
  const dir = tempFolder('classify-');
  git(dir, 'init', '--quiet', '--initial-branch=main');
  git(dir, 'config', 'user.name', 'fixture');
  git(dir, 'config', 'user.email', 'fixture@example.invalid');
  commit(dir, 'chore: init');
  for (const t of tags) git(dir, 'tag', t);
  return dir;
}

function commit(dir, message) {
  writeFileSync(join(dir, 'f.txt'), `${Math.random()}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', message);
}

async function classifyAfter(messages, tags = ['v1.0.0']) {
  const dir = repo(tags);
  for (const m of messages) commit(dir, m);
  return classify(commitsSince(dir, latestTag(dir, 'v')?.gitTag));
}

test('fix and perf are a patch, feat a minor', async () => {
  assert.equal(await classifyAfter(['fix: a']), 'patch');
  assert.equal(await classifyAfter(['perf(x): b']), 'patch');
  assert.equal(await classifyAfter(['fix: a', 'feat: b']), 'minor');
});

test('breaking commits are reported as breaking, never major', async () => {
  assert.equal(await classifyAfter(['feat!: drop x']), 'breaking');
  assert.equal(await classifyAfter(['fix: y\n\nBREAKING CHANGE: z']), 'breaking');
});

test('a revert naming the reverted commit is a patch; a bare revert: is not', async () => {
  assert.equal(await classifyAfter(['Revert "feat: x"\n\nThis reverts commit abc1234.']), 'patch');
  assert.equal(await classifyAfter(['revert: feat: x']), 'none');
});

// .github#259: commitlint fails the reverts below, because none releases.
test('a revert without its "This reverts commit <sha>." line, or of a merge commit, releases nothing', async () => {
  assert.equal(await classifyAfter(['Revert "fix: x"']), 'none');
  assert.equal(
    await classifyAfter(['Revert "Merge pull request #3 from o/x"\n\nThis reverts commit abc1234, reversing\nchanges made to def5678.']),
    'none',
  );
});

test('other types and release commits release nothing', async () => {
  assert.equal(await classifyAfter(['docs: readme', 'chore: x', 'ci: y', 'test: z']), 'none');
  assert.equal(await classifyAfter(['chore(release): v1.0.1']), 'none');
});

test('only commits after the latest tag of the prefix count', async () => {
  const dir = repo(['v1.0.0']);
  commit(dir, 'feat: before');
  git(dir, 'tag', 'v1.1.0');
  git(dir, 'tag', 'fixture-v0.0.1');
  commit(dir, 'fix: after');
  assert.deepEqual(latestTag(dir, 'v'), { version: '1.1.0', gitTag: 'v1.1.0' });
  assert.equal(await classify(commitsSince(dir, 'v1.1.0')), 'patch');
  assert.deepEqual(latestTag(dir, 'fixture-v'), { version: '0.0.1', gitTag: 'fixture-v0.0.1' });
  assert.equal(latestTag(dir, 'other-v'), null);
  assert.throws(() => latestTag(dir, 'x'), /Invalid tag_prefix/);
});

test('notes name the version and the commits', async () => {
  const dir = repo(['v1.0.0']);
  commit(dir, 'feat(api): add widgets');
  commit(dir, 'fix: null check');
  const text = await notes({
    commits: commitsSince(dir, 'v1.0.0'),
    last: { version: '1.0.0', gitTag: 'v1.0.0' },
    version: '1.1.0',
    prefix: 'v',
    repositoryUrl: 'https://github.com/o/r',
  });
  assert.match(text, /1\.1\.0/);
  assert.match(text, /add widgets/);
  assert.match(text, /null check/);
});

test('notes are capped below the GitHub release body limit', () => {
  assert.equal(capNotes('short'), 'short');
  const long = capNotes('x'.repeat(NOTES_LIMIT + 10));
  assert.ok(long.length < 125_000 - 200);
  assert.match(long, /truncated/);
});

test('an old caller Node is refused with a clear message', () => {
  assert.doesNotThrow(() => assertNode('20.8.1'));
  assert.doesNotThrow(() => assertNode('24.1.0'));
  assert.throws(() => assertNode('18.20.0'), /Node 20\.8\.1 or later.*18\.20\.0/);
});

// lib-publish runs classify.mjs by an absolute path under RUNNER_TEMP; through
// a symlinked path it used to exit 0 without doing anything (.github#334).
test('classify.mjs runs when started through a symlinked path', async () => {
  const { spawnSync } = await import('node:child_process');
  const { symlinkSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const root = fileURLToPath(new URL('../../..', import.meta.url));
  const link = join(tempFolder('classify-link-'), 'repo');
  symlinkSync(root, link);
  for (const script of [join(root, 'release/semantic/classify.mjs'), join(link, 'release/semantic/classify.mjs')]) {
    const r = spawnSync(process.execPath, [script, 'no-such-command'], { encoding: 'utf8' });
    assert.equal(r.status, 1, `${script}: exit ${r.status}\n${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /Unknown command 'no-such-command'/);
  }
});

// The same for run.mjs, which release-version.yml starts (.github#506). With
// no environment it refuses its inputs before it does anything.
test('run.mjs runs when started through a symlinked path', async () => {
  const { spawnSync } = await import('node:child_process');
  const { symlinkSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const root = fileURLToPath(new URL('../../..', import.meta.url));
  const cwd = tempFolder('run-link-');
  const link = join(cwd, 'repo');
  symlinkSync(root, link);
  const [direct, linked] = [root, link].map((folder) => {
    const r = spawnSync(process.execPath, [join(folder, 'release/semantic/run.mjs')], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH } });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  });
  assert.equal(direct.status, 1, direct.stdout + direct.stderr);
  assert.match(direct.stdout, /^::error::/);
  assert.deepEqual(linked, direct);
});
