// .github#309: changelog.d fragments fold into CHANGELOG.md.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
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
    { name: '12-a.md', text: '- **twelve** (.github#12).\n' },
    { name: '305-pages.md', text: '- **three-oh-five**\n  more\n\n' },
  ]);
  assert.equal(got, `${HEAD}- **three-oh-five**\n  more\n\n- **twelve** (.github#12).\n\n${OLD}`);
});

test('fold into an empty Unreleased section, before a released one, or at the end', () => {
  const f = [{ name: '7-a.md', text: '- seven\n' }];
  assert.equal(fold('## Unreleased\n\n## v1.0.0\n\n- x\n', f), '## Unreleased\n\n- seven\n\n## v1.0.0\n\n- x\n');
  assert.equal(fold('## Unreleased\n', f), '## Unreleased\n\n- seven\n');
  assert.equal(fold(HEAD + OLD, []), HEAD + OLD);
  assert.throws(() => fold('# Changelog\n', f), FoldError);
});

test('fragment names need the number and a slug', () => {
  assert.equal(fragmentNumber('309-changelog-fragments.md'), 309);
  assert.equal(fragmentNumber('7-a.md'), 7);
  for (const bad of ['309.md', '0-a.md', 'x.md', '309-a.txt', '309-.md', '309-A.md', '309_x.md', '../309-a.md', '309-a.md.bak']) {
    assert.throws(() => fragmentNumber(bad), FoldError, bad);
  }
});

test('fragment contents: list items, indented continuations and blank lines only', () => {
  assert.equal(fragmentText('1-a.md', '- a\n  b\n\n- c\n    d\n\n\n'), '- a\n  b\n\n- c\n    d');
  const bad = [
    '', '\n', 'text\n', '- a\r\n',
    '## Unreleased\n- a\n', '- a\n## b\n',
    '- a\n\n ## v9.9.9\n\n- b\n', // ATX heading indented 1 space ends the list
    '- a\n\nReleased\n========\n', // setext heading
    '- \n', '- a\n-\n', // bare items
    '- a\n b\n', // 1-space continuation leaves the item
    '- **a**\n  ## Breaking\n', '- # H\n', '- a\n  b\n  ---\n', '- a\n  ===\n', // headings inside an item
  ];
  for (const text of bad) assert.throws(() => fragmentText('1-a.md', text), FoldError, JSON.stringify(text));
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

const frag = (dir, name, text) => writeFileSync(join(dir, 'changelog.d', name), text);
const changelog = (dir) => readFileSync(join(dir, 'CHANGELOG.md'), 'utf8');
const cli = (dir, ...args) => spawnSync(process.execPath, [SCRIPT, '--root', dir, ...args], { encoding: 'utf8' });

test('the CLI folds and deletes the fragments, and keeps README.md', () => {
  const { dir } = repo();
  frag(dir, '2-b.md', '- two\n');
  frag(dir, '10-x.md', '- ten\n');
  assert.equal(cli(dir, '--check').status, 0);
  const r = cli(dir);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(changelog(dir), `${HEAD}- ten\n\n- two\n\n${OLD}`);
  assert.deepEqual(readdirSync(join(dir, 'changelog.d')), ['README.md']);
  assert.match(cli(dir).stdout, /no fragments/);
});

test('an invalid fragment fails the fold before anything is written', () => {
  const { dir } = repo();
  frag(dir, '2-b.md', '- two\n');
  frag(dir, '3-c.md', 'no list item\n');
  for (const args of [[], ['--check']]) {
    const r = cli(dir, ...args);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /changelog\.d\/3-c\.md: start with a "- " list item/);
  }
  assert.equal(changelog(dir), HEAD + OLD);
  assert.ok(existsSync(join(dir, 'changelog.d', '2-b.md')));
});

test('a PR-controlled name or line reaches the log as one encoded ::error:: line', () => {
  const { dir } = repo();
  frag(dir, 'x\n::warning::injected.md', '- x\n');
  let r = cli(dir, '--check');
  assert.equal(r.status, 1);
  assert.deepEqual(runnerCommands(r.stdout), ['error'], r.stdout);
  assert.match(r.stdout, /^::error::changelog\.d\/x%0A::warning::injected\.md: name it/);
  const { dir: d2 } = repo();
  frag(d2, '4-d.md', '- ok\n%\n::stop-commands::y\n');
  r = cli(d2, '--check');
  assert.equal(r.status, 1);
  assert.deepEqual(runnerCommands(r.stdout), ['error'], r.stdout);
  assert.match(r.stdout, /got: %25$/m);
});

test('--check-pr: a fragment-only PR passes; a hand edit of the entries fails', () => {
  const { dir, g } = repo();
  const base = commit(g, 'base');
  frag(dir, '5-e.md', '- five\n');
  commit(g, 'fragment');
  assert.match(cli(dir, '--check-pr', base).stdout, /CHANGELOG\.md unchanged/);
  writeFileSync(join(dir, 'CHANGELOG.md'), `${HEAD}- hand edit\n\n${OLD}`);
  commit(g, 'hand edit');
  const r = cli(dir, '--check-pr', base);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^::error::CHANGELOG\.md changed from "## Unreleased" down, but no changelog\.d fragment was folded/);
});

test('--check-pr: the header above "## Unreleased" may change', () => {
  const { dir, g } = repo();
  const base = commit(g, 'base');
  writeFileSync(join(dir, 'CHANGELOG.md'), changelog(dir).replace('Hand-maintained.', 'Hand-maintained. See changelog.d/.'));
  commit(g, 'header');
  const r = cli(dir, '--check-pr', base);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /changed above "## Unreleased" only/);
  // ...but holds no entries or sections.
  for (const sneak of ['- **my feature** (#400)', '## v1.5.0', '1. item', 'Title\n---', '> - **quoted** (#400)', '<li>feature</li>']) {
    writeFileSync(join(dir, 'CHANGELOG.md'), changelog(dir).replace('## Unreleased', `${sneak}\n\n## Unreleased`));
    commit(g, 'sneak');
    const s = cli(dir, '--check-pr', base);
    assert.equal(s.status, 1, sneak);
    assert.match(s.stdout, /the header above "## Unreleased" may hold prose only/);
    g('reset', '-q', '--hard', 'HEAD~1');
  }
});

test('--check-pr: a pending fragment may not be deleted, renamed or modified unfolded', () => {
  const { dir, g } = repo();
  frag(dir, '5-e.md', '- five\n');
  const base = commit(g, 'base with a fragment');
  g('rm', '-q', 'changelog.d/5-e.md');
  commit(g, 'drop the fragment');
  let r = cli(dir, '--check-pr', base);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^::error::changelog\.d\/5-e\.md deleted without folding/);

  g('checkout', '-q', base);
  frag(dir, '5-e.md', '- five, overwritten by another PR\n');
  commit(g, 'overwrite');
  r = cli(dir, '--check-pr', base);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^::error::changelog\.d\/5-e\.md changed: a pending fragment is another PR's entry/);

  g('checkout', '-q', base);
  g('rm', '-q', 'changelog.d/5-e.md');
  writeFileSync(join(dir, 'other.md'), '- five, swapped through a link\n');
  symlinkSync('../other.md', join(dir, 'changelog.d', '5-e.md'));
  commit(g, 'symlink');
  r = cli(dir, '--check-pr', base);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /changelog\.d\/5-e\.md changed: a pending fragment/);
  assert.match(cli(dir, '--check').stdout, /changelog\.d\/5-e\.md: must be a regular file/);

  // A rename is a delete without a fold (a stale fold PR could fold the old
  // name while the new one stays pending).
  g('checkout', '-q', base);
  g('mv', 'changelog.d/5-e.md', 'changelog.d/50-fixed-number.md');
  commit(g, 'rename');
  r = cli(dir, '--check-pr', base);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /changelog\.d\/5-e\.md deleted without folding/);

  // Renaming and folding in one change would leave the entry pending too.
  writeFileSync(join(dir, 'CHANGELOG.md'), fold(changelog(dir), [{ name: '5-e.md', text: '- five\n' }]));
  commit(g, 'rename and fold');
  r = cli(dir, '--check-pr', base);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /changelog\.d\/50-fixed-number\.md added: a fold PR adds no fragments/);

  // Repair: a fragment with an invalid name (pushed straight to main) may be
  // renamed to a valid one with the same text.
  const { dir: d3, g: g3 } = repo();
  frag(d3, 'Fix-thing.md', '- fixed\n');
  const b3 = commit(g3, 'invalid name on main');
  g3('mv', 'changelog.d/Fix-thing.md', 'changelog.d/412-fix-thing.md');
  commit(g3, 'repair');
  r = cli(d3, '--check-pr', b3);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(cli(d3, '--check').status, 0);
  // One repaired file per invalid one: two equal invalid fragments for one
  // valid file still lose an entry.
  const { dir: d4, g: g4 } = repo();
  frag(d4, 'Foo.md', '- x\n');
  frag(d4, 'Bar.md', '- x\n');
  const b4 = commit(g4, 'two invalid, same text');
  g4('rm', '-q', 'changelog.d/Foo.md', 'changelog.d/Bar.md');
  frag(d4, '412-x.md', '- x\n');
  commit(g4, 'repair one');
  r = cli(d4, '--check-pr', b4);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /deleted without folding/);

  // Adding a fragment and editing README.md are fine.
  g('checkout', '-q', base);
  frag(dir, '6-new.md', '- six\n');
  writeFileSync(join(dir, 'changelog.d', 'README.md'), 'Edited.\n');
  commit(g, 'add, edit README');
  r = cli(dir, '--check-pr', base);
  assert.equal(r.status, 0, r.stdout);

  // Two equal fragments dropped for one new one: still a loss.
  const { dir: d2, g: g2 } = repo();
  frag(d2, '400-a.md', '- same\n');
  frag(d2, '401-b.md', '- same\n');
  const b2 = commit(g2, 'two equal fragments');
  g2('rm', '-q', 'changelog.d/400-a.md', 'changelog.d/401-b.md');
  frag(d2, '402-c.md', '- same\n');
  commit(g2, 'drop two, add one');
  r = cli(d2, '--check-pr', b2);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /deleted without folding/);
});

test('--check-pr: a fragment with invalid contents may be repaired (.github#338)', () => {
  // Contents that fail the rules reached main (a direct push, or a rule
  // tightened later): --check fails every PR until a PR fixes them.
  const { dir, g } = repo();
  frag(dir, '7-broken.md', '# not a list item\n');
  frag(dir, '8-ok.md', '- eight\n');
  const base = commit(g, 'invalid contents on main');
  assert.equal(cli(dir, '--check').status, 1);

  // An in-place edit to valid text passes both checks.
  frag(dir, '7-broken.md', '- seven, repaired\n');
  commit(g, 'repair in place');
  let r = cli(dir, '--check-pr', base);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(cli(dir, '--check').status, 0);

  // With a valid name it is repaired in place only: a rename is a delete,
  // and two PRs deleting one file merge without a conflict, so a stale fold
  // PR could land the entry twice.
  g('checkout', '-q', base);
  g('rm', '-q', 'changelog.d/7-broken.md');
  frag(dir, '7-repaired.md', '- seven, repaired\n');
  commit(g, 'repair by rename');
  r = cli(dir, '--check-pr', base);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /changelog\.d\/7-broken\.md deleted without folding/);

  // Not a repair: a still-invalid edit, or an edit of a valid fragment.

  g('checkout', '-q', base);
  frag(dir, '7-broken.md', '## still not a list item\n');
  commit(g, 'still invalid');
  r = cli(dir, '--check-pr', base);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /changelog\.d\/7-broken\.md changed: a pending fragment/);

  g('checkout', '-q', base);
  frag(dir, '8-ok.md', '- eight, overwritten\n');
  commit(g, 'edit a valid fragment');
  r = cli(dir, '--check-pr', base);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /changelog\.d\/8-ok\.md changed: a pending fragment/);

  // A valid fragment can't be dropped by adding one with its number.
  g('checkout', '-q', base);
  g('rm', '-q', 'changelog.d/8-ok.md');
  frag(dir, '8-replacement.md', '- eight, replaced\n');
  commit(g, 'replace a valid fragment');
  r = cli(dir, '--check-pr', base);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /changelog\.d\/8-ok\.md deleted without folding/);

  // Name and contents both invalid: no edit or same-text rename can pass,
  // so a delete plus a valid fragment with the same number (compared as
  // numbers) repairs it.
  const { dir: d2, g: g2 } = repo();
  frag(d2, '0338-foo.md', '# heading\n');
  const b2 = commit(g2, 'invalid name and contents');
  g2('rm', '-q', 'changelog.d/0338-foo.md');
  frag(d2, '339-foo.md', '- foo\n');
  commit(g2, 'wrong number');
  r = cli(d2, '--check-pr', b2);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /0338-foo\.md deleted without folding/);
  g2('rm', '-q', 'changelog.d/339-foo.md');
  frag(d2, '338-foo.md', '- foo\n');
  commit(g2, 'repair');
  r = cli(d2, '--check-pr', b2);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(cli(d2, '--check').status, 0);

  // Name repairs (same text) are matched first, so a content repair can't
  // take the fragment a name repair needs.
  const { dir: d3, g: g3 } = repo();
  frag(d3, '5-Zed.md', '- foo\n');
  frag(d3, '5-Aaa.md', '# heading\n');
  const b3 = commit(g3, 'two broken fragments');
  g3('rm', '-q', 'changelog.d/5-Zed.md', 'changelog.d/5-Aaa.md');
  frag(d3, '5-a.md', '- foo\n');
  frag(d3, '5-b.md', '- notes\n');
  commit(g3, 'repair both');
  r = cli(d3, '--check-pr', b3);
  assert.equal(r.status, 0, r.stdout);

  // Without a number above 0 nothing ties a new fragment to the old one, so
  // a PR's own entry can't stand in for it.
  for (const old of ['Notes.md', '0-foo.md']) {
    const { dir: d5, g: g5 } = repo();
    frag(d5, old, '# fixed login\n');
    const b5 = commit(g5, 'unnumbered broken fragment');
    g5('rm', '-q', `changelog.d/${old}`);
    frag(d5, '400-new-feature.md', '- feature\n');
    commit(g5, 'unrelated PR drops it');
    r = cli(d5, '--check-pr', b5);
    assert.equal(r.status, 1, old);
    assert.match(r.stdout, /deleted without folding/);
  }

  // Delete plus add is only for a fragment whose name and contents both
  // fail. A bad name with valid text takes the same-text rename, so it
  // can't be swapped for other text; the added text must pass too.
  for (const [oldText, newText] of [
    ['- foo\n', '- something else\n'],
    ['# heading\n', '# still a heading\n'],
  ]) {
    const { dir: d6, g: g6 } = repo();
    frag(d6, '0338-foo.md', oldText);
    const b6 = commit(g6, 'broken fragment');
    g6('rm', '-q', 'changelog.d/0338-foo.md');
    frag(d6, '338-foo.md', newText);
    commit(g6, 'not a repair');
    r = cli(d6, '--check-pr', b6);
    assert.equal(r.status, 1, oldText);
    assert.match(r.stdout, /0338-foo\.md deleted without folding/);
  }

  // A link or directory fragment is not a regular file, which --check
  // requires, so a repair can't be or leave one; an admin fixes those.
  const { dir: d7, g: g7 } = repo();
  frag(d7, '8-ok.md', '- eight\n');
  frag(d7, '0338-foo.md', '# heading\n');
  symlinkSync('/etc/hostname', join(d7, 'changelog.d', '7-link.md'));
  const b7 = commit(g7, 'a link and a broken fragment');
  // A link repointed at valid text is not a repair.
  g7('rm', '-q', 'changelog.d/7-link.md');
  symlinkSync('8-ok.md', join(d7, 'changelog.d', '7-link.md'));
  commit(g7, 'repoint the link');
  r = cli(d7, '--check-pr', b7);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /7-link\.md changed: a pending fragment/);
  // Nor is an added link to valid text with the broken fragment's number.
  g7('checkout', '-q', b7);
  g7('rm', '-q', 'changelog.d/0338-foo.md');
  symlinkSync('8-ok.md', join(d7, 'changelog.d', '338-foo.md'));
  commit(g7, 'repair with a link');
  r = cli(d7, '--check-pr', b7);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /0338-foo\.md deleted without folding/);
  // Nor a regular file for a link, or for a file inside a directory, on
  // main: neither the delete plus add nor an in-place edit.
  const { dir: d8, g: g8 } = repo();
  symlinkSync('/etc/hostname', join(d8, 'changelog.d', '0338-link.md'));
  mkdirSync(join(d8, 'changelog.d', '0339-dir.md'));
  writeFileSync(join(d8, 'changelog.d', '0339-dir.md', 'x'), '# heading\n');
  mkdirSync(join(d8, 'changelog.d', '9-dir.md'));
  writeFileSync(join(d8, 'changelog.d', '9-dir.md', 'x'), '# heading\n');
  const b8 = commit(g8, 'links and directories');
  for (const [gone, name] of [['0338-link.md', '338-foo.md'], ['0339-dir.md', '339-foo.md']]) {
    g8('checkout', '-q', b8);
    g8('rm', '-rq', `changelog.d/${gone}`);
    frag(d8, name, '- foo\n');
    commit(g8, `replace ${gone}`);
    r = cli(d8, '--check-pr', b8);
    assert.equal(r.status, 1, gone);
    assert.match(r.stdout, /deleted without folding/);
  }
  g8('checkout', '-q', b8);
  frag(d8, '9-dir.md/x', '- nine\n');
  commit(g8, 'edit inside a directory');
  r = cli(d8, '--check-pr', b8);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /9-dir\.md\/x changed: a pending fragment/);
});

test('--check-pr: a fold PR passes only with the fold output unchanged', () => {
  const { dir, g } = repo();
  frag(dir, '5-e.md', '- five\n');
  frag(dir, '6-f.md', '- six\n');
  const base = commit(g, 'base with fragments');
  assert.equal(cli(dir).status, 0);
  commit(g, 'fold');
  assert.match(cli(dir, '--check-pr', base).stdout, /the fold of 2 fragment\(s\)/);
  // The fold PR's own fragment (even with other text) goes in a separate PR.
  frag(dir, '8-h.md', '- eight\n');
  commit(g, 'fold plus a fragment');
  assert.match(cli(dir, '--check-pr', base).stdout, /changelog\.d\/8-h\.md added: a fold PR adds no fragments/);
  g('reset', '-q', '--hard', 'HEAD~1');
  writeFileSync(join(dir, 'CHANGELOG.md'), changelog(dir).replace('- six', '- six, edited'));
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
