// .github#309: changelog.d fragments fold into CHANGELOG.md.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fold, FoldError, fragmentNumber, fragmentText } from './changelog-fold.mjs';
import { runnerCommands } from './workflow-command.mjs';

const SCRIPT = new URL('./changelog-fold.mjs', import.meta.url).pathname;
const HEAD = '# Changelog\n\nHand-maintained.\n\n## Unreleased\n\n';
const OLD = '- **old entry** (.github#1).\n  Second line.\n';

test('two fragments in, one Unreleased section out, highest number first', () => {
  const got = fold(HEAD + OLD, [
    { name: '12.md', text: '- **twelve** (.github#12).\n' },
    { name: '305-pages.md', text: '- **three-oh-five**\n  more\n\n' },
  ]);
  assert.equal(got, `${HEAD}- **three-oh-five**\n  more\n\n- **twelve** (.github#12).\n\n${OLD}`);
});

test('fold into an empty Unreleased section, before a released one, or at the end', () => {
  const f = [{ name: '7.md', text: '- seven\n' }];
  assert.equal(fold('## Unreleased\n\n## v1.0.0\n\n- x\n', f), '## Unreleased\n\n- seven\n\n## v1.0.0\n\n- x\n');
  assert.equal(fold('## Unreleased\n', f), '## Unreleased\n\n- seven\n');
  assert.equal(fold(HEAD + OLD, []), HEAD + OLD);
  assert.throws(() => fold('# Changelog\n', f), FoldError);
});

test('fragment names and contents are checked', () => {
  assert.equal(fragmentNumber('309.md'), 309);
  assert.equal(fragmentNumber('309-changelog-fragments.md'), 309);
  for (const bad of ['0.md', 'x.md', '309.txt', '309-.md', '309-A.md', '309_x.md', '../309.md', '309.md.bak']) {
    assert.throws(() => fragmentNumber(bad), FoldError, bad);
  }
  assert.equal(fragmentText('1.md', '- a\n  b\n\n\n'), '- a\n  b');
  for (const bad of ['', '\n', 'text\n', '## Unreleased\n- a\n', '- a\n## b\n', '- a\r\n']) {
    assert.throws(() => fragmentText('1.md', bad), FoldError, JSON.stringify(bad));
  }
});

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'changelog-fold-'));
  const g = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.name', 't');
  g('config', 'user.email', 't@example.com');
  mkdirSync(join(dir, 'changelog.d'));
  writeFileSync(join(dir, 'changelog.d', 'README.md'), 'How to add an entry.\n');
  writeFileSync(join(dir, 'CHANGELOG.md'), HEAD + OLD);
  return { dir, g };
}

const commit = (g, msg) => {
  g('add', '-A');
  g('commit', '-q', '-m', msg);
  return g('rev-parse', 'HEAD').trim();
};

const cli = (dir, ...args) => spawnSync(process.execPath, [SCRIPT, '--root', dir, ...args], { encoding: 'utf8' });

test('the CLI folds and deletes the fragments, and keeps README.md', () => {
  const { dir } = repo();
  writeFileSync(join(dir, 'changelog.d', '2.md'), '- two\n');
  writeFileSync(join(dir, 'changelog.d', '10-x.md'), '- ten\n');
  assert.equal(cli(dir, '--check').status, 0);
  const r = cli(dir);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'), `${HEAD}- ten\n\n- two\n\n${OLD}`);
  assert.deepEqual(readdirSync(join(dir, 'changelog.d')), ['README.md']);
  assert.match(cli(dir).stdout, /no fragments/);
});

test('an invalid fragment fails the fold before anything is written', () => {
  const { dir } = repo();
  writeFileSync(join(dir, 'changelog.d', '2.md'), '- two\n');
  writeFileSync(join(dir, 'changelog.d', '3.md'), 'no list item\r\n::stop-commands::x\n');
  for (const args of [[], ['--check']]) {
    const r = cli(dir, ...args);
    assert.equal(r.status, 1);
    assert.deepEqual(runnerCommands(r.stdout), ['error'], r.stdout);
    assert.match(r.stdout, /changelog\.d\/3\.md: use LF/);
  }
  assert.equal(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'), HEAD + OLD);
  assert.ok(existsSync(join(dir, 'changelog.d', '2.md')));
  writeFileSync(join(dir, 'changelog.d', 'notes.md'), '- x\n');
  writeFileSync(join(dir, 'changelog.d', '3.md'), '- three\n');
  assert.match(cli(dir, '--check').stdout, /notes\.md: name it/);
});

test('--check-pr: a fragment-only PR passes; a hand edit of CHANGELOG.md fails', () => {
  const { dir, g } = repo();
  const base = commit(g, 'base');
  writeFileSync(join(dir, 'changelog.d', '5.md'), '- five\n');
  commit(g, 'fragment');
  assert.match(cli(dir, '--check-pr', base).stdout, /CHANGELOG\.md unchanged/);
  writeFileSync(join(dir, 'CHANGELOG.md'), `${HEAD}- hand edit\n\n${OLD}`);
  commit(g, 'hand edit');
  const r = cli(dir, '--check-pr', base);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^::error::CHANGELOG\.md changed, but no changelog\.d fragment was folded/);
});

test('--check-pr: deleting a fragment without folding it fails', () => {
  const { dir, g } = repo();
  writeFileSync(join(dir, 'changelog.d', '5.md'), '- five\n');
  const base = commit(g, 'base with a fragment');
  g('rm', '-q', 'changelog.d/5.md');
  commit(g, 'drop the fragment');
  const r = cli(dir, '--check-pr', base);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^::error::changelog\.d\/5\.md deleted without folding/);
  // Renaming it with the same text keeps the entry.
  g('checkout', '-q', base);
  g('mv', 'changelog.d/5.md', 'changelog.d/50-fixed-number.md');
  commit(g, 'rename');
  assert.equal(cli(dir, '--check-pr', base).status, 0);
  // Editing a fragment, or README.md, is fine.
  const { dir: d2, g: g2 } = repo();
  writeFileSync(join(d2, 'changelog.d', '5.md'), '- five\n');
  const b2 = commit(g2, 'base');
  writeFileSync(join(d2, 'changelog.d', '5.md'), '- five, fixed\n');
  writeFileSync(join(d2, 'changelog.d', 'README.md'), 'Edited.\n');
  commit(g2, 'edit');
  assert.equal(cli(d2, '--check-pr', b2).status, 0);
});

test('--check-pr: a fold PR passes only with the fold output unchanged', () => {
  const { dir, g } = repo();
  writeFileSync(join(dir, 'changelog.d', '5.md'), '- five\n');
  writeFileSync(join(dir, 'changelog.d', '6.md'), '- six\n');
  const base = commit(g, 'base with fragments');
  assert.equal(cli(dir).status, 0);
  // A fragment merged to main after the fold branch was cut stays a fragment.
  writeFileSync(join(dir, 'changelog.d', '7.md'), '- seven\n');
  commit(g, 'fold');
  assert.match(cli(dir, '--check-pr', base).stdout, /the fold of 2 fragment\(s\)/);
  writeFileSync(join(dir, 'CHANGELOG.md'), readFileSync(join(dir, 'CHANGELOG.md'), 'utf8').replace('- six', '- six, edited'));
  commit(g, 'edit while folding');
  const r = cli(dir, '--check-pr', base);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /is not the fold of the 2 fragment\(s\) this change deletes/);
});

test('--check-pr refuses an option-like or odd base revision', () => {
  const { dir, g } = repo();
  commit(g, 'base');
  for (const bad of ['--output=x', 'a b', 'HEAD;x']) {
    const r = cli(dir, '--check-pr', bad);
    assert.equal(r.status, 1, bad);
    assert.match(r.stdout, /not a git revision/);
  }
  assert.equal(cli(dir, '--check-pr', 'HEAD').status, 0);
});
