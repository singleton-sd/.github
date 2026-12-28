#!/usr/bin/env node
/**
 * CHANGELOG fragments (.github#309). Each PR adds changelog.d/<N>[-slug].md,
 * where N is its issue or PR number, holding its entry as one or more
 * "- **...**" list items. No two PRs touch the same file, so one PR's merge
 * no longer puts every other open PR in conflict on CHANGELOG.md.
 *
 *   node scripts/changelog-fold.mjs
 *     Folds every fragment into CHANGELOG.md under "## Unreleased" (highest
 *     N first, above the entries already there) and deletes the fragments.
 *     Run it on a branch from main and open a "fold changelog" PR with its
 *     output unchanged. Nothing is written if any fragment is invalid.
 *   node scripts/changelog-fold.mjs --check
 *     Checks fragment names and contents (self-ci).
 *   node scripts/changelog-fold.mjs --check-pr <base>
 *     Fails when CHANGELOG.md differs between <base> and HEAD, unless HEAD's
 *     CHANGELOG.md is exactly the fold, into <base>'s, of the fragments the
 *     change deletes (self-ci, with <base> the PR merge commit's first
 *     parent). Locally, pass `git merge-base origin/main HEAD`. Also fails
 *     when a fragment is deleted (not renamed) and CHANGELOG.md is not
 *     changed.
 *
 * --root <dir> runs against another checkout (tests).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorText, escapeData, printable } from './workflow-command.mjs';

const DIR = 'changelog.d';
const FILE = 'CHANGELOG.md';
const HEADING = '## Unreleased';
const NAME = /^([1-9][0-9]*)(?:-[a-z0-9]+(?:-[a-z0-9]+)*)?\.md$/;
// Files in changelog.d that are not fragments.
const KEEP = new Set(['README.md']);

export class FoldError extends Error {}

/** Returns the fragment's number, or throws for a name that is not one. */
export function fragmentNumber(name) {
  const m = NAME.exec(name);
  if (!m) throw new FoldError(`${DIR}/${name}: name it <issue or PR number>[-slug].md, for example 309-changelog-fragments.md`);
  return Number(m[1]);
}

/** Returns the fragment's entry text without trailing newlines, or throws. */
export function fragmentText(name, text) {
  if (text.includes('\r')) throw new FoldError(`${DIR}/${name}: use LF line endings`);
  const body = text.replace(/\n+$/, '');
  if (!body.trim()) throw new FoldError(`${DIR}/${name}: empty fragment`);
  if (!body.startsWith('- ')) throw new FoldError(`${DIR}/${name}: start with a "- " list item, as CHANGELOG.md entries do`);
  if (/^#/m.test(body)) throw new FoldError(`${DIR}/${name}: no headings; the fold puts entries under "${HEADING}"`);
  return body;
}

/** Highest number first; ties by name. */
export function sortFragments(fragments) {
  return [...fragments].sort((a, b) => fragmentNumber(b.name) - fragmentNumber(a.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Returns changelog with the fragments' entries first under "## Unreleased". */
export function fold(changelog, fragments) {
  if (!fragments.length) return changelog;
  const lines = changelog.split('\n');
  const at = lines.indexOf(HEADING);
  if (at < 0) throw new FoldError(`${FILE} has no "${HEADING}" line`);
  const entries = sortFragments(fragments).map((f) => fragmentText(f.name, f.text)).join('\n\n');
  let rest = at + 1;
  while (rest < lines.length && lines[rest] === '') rest += 1;
  const tail = lines.slice(rest);
  const sep = tail.length && tail.join('\n') !== '' ? ['', ...tail] : [''];
  return [...lines.slice(0, at + 1), '', entries, ...sep].join('\n');
}

function readFragments(root) {
  const dir = join(root, DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => !KEEP.has(name))
    .map((name) => {
      fragmentNumber(name);
      const text = readFileSync(join(dir, name), 'utf8');
      fragmentText(name, text);
      return { name, text };
    });
}

function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function checkPr(root, base) {
  if (!/^[0-9A-Za-z._/^~-]+$/.test(base) || base.startsWith('-')) throw new FoldError(`--check-pr: not a git revision: ${base}`);
  const changes = git(root, ['diff', '--no-renames', '--name-status', base, 'HEAD', '--', FILE, DIR])
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t'));
  const deletedPaths = changes
    .filter(([status, path]) => status === 'D' && path.startsWith(`${DIR}/`) && !KEEP.has(path.slice(DIR.length + 1)))
    .map(([, path]) => path);
  if (!changes.some(([, path]) => path === FILE)) {
    // A fragment leaves changelog.d only through a fold, or its entry is
    // lost. A rename (same text under a new name, which --no-renames shows
    // as a delete plus an add) keeps it.
    const added = new Set(
      changes
        .filter(([status, path]) => status === 'A' && path.startsWith(`${DIR}/`))
        .map(([, path]) => readFileSync(join(root, path), 'utf8')),
    );
    const lost = deletedPaths.filter((path) => !added.has(git(root, ['show', `${base}:${path}`])));
    if (lost.length) throw new FoldError(`${lost.join(', ')} deleted without folding into ${FILE}: restore it, or fold with node scripts/changelog-fold.mjs (.github#309).`);
    return `${FILE} unchanged`;
  }
  const deleted = deletedPaths.map((path) => ({ name: path.slice(DIR.length + 1), text: git(root, ['show', `${base}:${path}`]) }));
  const how = `Add your entry as ${DIR}/<issue or PR number>.md instead; only a fold PR (node scripts/changelog-fold.mjs, output unchanged) edits ${FILE} (.github#309).`;
  if (!deleted.length) throw new FoldError(`${FILE} changed, but no ${DIR} fragment was folded. ${how}`);
  const want = fold(git(root, ['show', `${base}:${FILE}`]), deleted);
  const got = readFileSync(join(root, FILE), 'utf8');
  if (got !== want) throw new FoldError(`${FILE} is not the fold of the ${deleted.length} fragment(s) this change deletes. ${how}`);
  return `${FILE} is the fold of ${deleted.length} fragment(s)`;
}

function main(argv) {
  let root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const args = [...argv];
  const r = args.indexOf('--root');
  if (r >= 0) [, root] = args.splice(r, 2);
  if (args[0] === '--check' && args.length === 1) {
    const n = readFragments(root).length;
    process.stdout.write(`changelog-fold: ${n} fragment(s) OK\n`);
    return;
  }
  if (args[0] === '--check-pr' && args.length === 2) {
    process.stdout.write(`changelog-fold: ${printable(checkPr(root, args[1]))}\n`);
    return;
  }
  if (args.length) throw new FoldError(`usage: changelog-fold.mjs [--check | --check-pr <base>] [--root <dir>]`);
  const fragments = readFragments(root);
  if (!fragments.length) {
    process.stdout.write(`changelog-fold: no fragments in ${DIR}\n`);
    return;
  }
  const file = join(root, FILE);
  writeFileSync(file, fold(readFileSync(file, 'utf8'), fragments));
  for (const f of fragments) unlinkSync(join(root, DIR, f.name));
  process.stdout.write(`changelog-fold: folded ${fragments.length} fragment(s) into ${FILE}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    process.stdout.write(`::error::${escapeData(errorText(err))}\n`);
    process.exit(1);
  }
}
