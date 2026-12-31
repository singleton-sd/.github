#!/usr/bin/env node
/**
 * CHANGELOG fragments (.github#309). Each PR adds
 * changelog.d/<issue number>-<slug>.md holding its entry as one or more
 * "- **...**" list items. No two PRs touch the same file, so one PR's merge
 * no longer puts every other open PR in conflict on CHANGELOG.md.
 *
 *   node scripts/changelog-fold.mjs
 *     Folds every fragment into CHANGELOG.md under "## Unreleased" (highest
 *     number first, not merge order, above the entries already there) and
 *     deletes the fragments. Run it on a branch from main and open a "fold
 *     changelog" PR with its output unchanged. Nothing is written if any
 *     fragment is invalid.
 *   node scripts/changelog-fold.mjs --check
 *     Checks fragment names and contents (self-ci).
 *   node scripts/changelog-fold.mjs --check-pr <base>
 *     Compares HEAD with <base> (self-ci: the PR merge commit's first
 *     parent; locally: `git merge-base origin/main HEAD`). Fails when
 *     CHANGELOG.md from "## Unreleased" down is not exactly the fold of the
 *     fragments the change deletes (the header above it may change), when a
 *     fragment is deleted or renamed without that fold, or when a fragment
 *     present at <base> is modified. A repair is the one exception: a
 *     pending fragment whose name or contents fail the rules (pushed to main
 *     directly, or under an older rule) may be fixed (.github#338).
 *
 * --root <dir> runs against another checkout (tests).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDirectly } from './run-directly.mjs';
import { errorText, escapeData, printable } from './workflow-command.mjs';

const DIR = 'changelog.d';
const FILE = 'CHANGELOG.md';
const HEADING = '## Unreleased';
const NAME = /^([1-9][0-9]*)-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;
// Files in changelog.d that are not fragments.
const KEEP = new Set(['README.md']);

export class FoldError extends Error {}

/** Returns the fragment's number, or throws for a name that is not one. */
export function fragmentNumber(name) {
  const m = NAME.exec(name);
  if (!m) throw new FoldError(`${DIR}/${name}: name it <issue number>-<slug>.md, for example 309-changelog-fragments.md`);
  return Number(m[1]);
}

/** Returns the fragment's entry text without trailing newlines, or throws. */
export function fragmentText(name, text) {
  if (text.includes('\r')) throw new FoldError(`${DIR}/${name}: use LF line endings`);
  const body = text.replace(/\n+$/, '');
  if (!body.trim()) throw new FoldError(`${DIR}/${name}: empty fragment`);
  if (!body.startsWith('- ')) throw new FoldError(`${DIR}/${name}: start with a "- " list item, as CHANGELOG.md entries do`);
  // Each line is a list item with text, a continuation indented 2+ spaces,
  // or blank: no heading (ATX at any indent below 2, or setext), no bare
  // item, nothing at column 0 that would leave the list.
  const bad = body.split('\n').find((line) => {
    if (line === '') return false;
    if (!/^- \S/.test(line) && !/^ {2,}\S/.test(line)) return true;
    const text = line.replace(/^(?:- | +)/, '');
    return /^#{1,6}(?:\s|$)/.test(text) || /^[=-]+\s*$/.test(text);
  });
  if (bad !== undefined) throw new FoldError(`${DIR}/${name}: every line must be a "- " list item with text, a continuation indented 2 or more spaces, or blank (no headings); got: ${bad}`);
  return body;
}

/** Highest number first (not merge order); ties by name. */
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
      if (!lstatSync(join(dir, name)).isFile()) throw new FoldError(`${DIR}/${name}: must be a regular file, not a link or directory`);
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
  const fragment = (path) => path.startsWith(`${DIR}/`) && !KEEP.has(path.slice(DIR.length + 1));
  const atBase = (path) => git(root, ['show', `${base}:${path}`]);
  const nameOf = (path) => path.slice(DIR.length + 1);
  // Only a regular file directly in changelog.d is repaired, on both sides,
  // as --check requires: a link or directory fragment on main is fixed by
  // an admin (.github#338).
  const direct = (path) => !nameOf(path).includes('/');
  const regularAtHead = (path) => direct(path) && lstatSync(join(root, path)).isFile();
  const regularAtBase = (path) => direct(path) && /^100(?:644|755) blob /.test(git(root, ['ls-tree', base, '--', path]));
  // True when the text passes the content rules; other errors propagate.
  const validText = (path, text) => {
    try {
      fragmentText(nameOf(path), text);
      return true;
    } catch (error) {
      if (error instanceof FoldError) return false;
      throw error;
    }
  };
  // A fragment present at <base> is another PR's pending entry: a change
  // here would edit or drop it unseen. Correct an entry with a new fragment.
  // Any status but add or delete (M, T for a type change such as a symlink).
  // The exception is a content repair (.github#338): an in-place edit of a
  // fragment whose text fails the content rules at <base>, so it can
  // neither fold nor pass --check, to text that passes them.
  const contentRepair = (status, path) =>
    status === 'M' &&
    regularAtHead(path) &&
    regularAtBase(path) &&
    !validText(path, atBase(path)) &&
    validText(path, readFileSync(join(root, path), 'utf8'));
  const modified = changes
    .filter(([status, path]) => status !== 'A' && status !== 'D' && fragment(path) && !contentRepair(status, path))
    .map(([, path]) => path);
  if (modified.length) throw new FoldError(`${modified.join(', ')} changed: a pending fragment is another PR's entry. Leave it as it is and add a new fragment to correct it (.github#309).`);
  // A deleted fragment must be folded. A rename counts as a delete too: a
  // stale fold PR could otherwise fold the old name while the new one stays
  // pending, and the entry would land twice. A misnamed fragment folds fine.
  // The one rename allowed is a repair: from a name that fails NAME (it
  // reached main by a direct push or a rule change, and can neither fold
  // nor pass --check) to a valid one, with the same text.
  // When the name fails NAME and the contents fail the rules too, neither an
  // edit nor a same-text rename can pass, so a delete plus an added validly
  // named fragment with valid text and the same leading number repairs it
  // (.github#338). Without a number above 0 there is nothing to tie the new
  // fragment to the old one (any PR's own entry would do), so an admin
  // fixes it on main. The number ties it only loosely: a PR's own entry
  // for the same issue passes too, so the new fragment must carry the old
  // entry. A fragment with a valid name is repaired in place instead: two
  // PRs that delete the same file merge without a conflict, so a stale fold
  // PR could land it twice. Two repairs of one invalid name under different
  // new names can still both land, and fold keeps both, so the entry is
  // listed twice (as with the same-text name repair). So can a fold PR
  // opened before the rule change that broke the fragment, until its check
  // re-runs and fold() fails on the old text.
  // Each validly named added fragment repairs at most one deleted fragment;
  // same-text name repairs are matched first.
  const validName = (path) => NAME.test(nameOf(path));
  const leadingNumber = (path) => {
    const m = /^([0-9]+)-/.exec(nameOf(path));
    return m && Number(m[1]) > 0 ? Number(m[1]) : undefined;
  };
  const added = changes
    .filter(([status, path]) => status === 'A' && fragment(path) && validName(path) && regularAtHead(path))
    .map(([, path]) => ({ path, text: readFileSync(join(root, path), 'utf8'), used: false }));
  const claim = (fits) => {
    const match = added.find((a) => !a.used && fits(a));
    if (match) match.used = true;
    return Boolean(match);
  };
  const deleted = changes
    .filter(([status, path]) => status === 'D' && fragment(path))
    .map(([, path]) => ({ path, name: nameOf(path), text: atBase(path), repaired: false }));
  for (const f of deleted) {
    if (!validName(f.path) && regularAtBase(f.path)) f.repaired = claim((a) => a.text === f.text);
  }
  for (const f of deleted) {
    if (f.repaired || validName(f.path) || validText(f.path, f.text) || !regularAtBase(f.path)) continue;
    const n = leadingNumber(f.path);
    if (n !== undefined) f.repaired = claim((a) => n === leadingNumber(a.path) && validText(a.path, a.text));
  }
  const folded = deleted.filter((f) => !f.repaired).map(({ path, name, text }) => ({ path, name, text }));
  if (!changes.some(([, path]) => path === FILE)) {
    if (folded.length) throw new FoldError(`${folded.map((f) => f.path).join(', ')} deleted without folding into ${FILE}: restore it, or fold with node scripts/changelog-fold.mjs (.github#309).`);
    return `${FILE} unchanged`;
  }
  // A fold PR adds no fragments, so it cannot fold an entry and keep it
  // pending under a new name (it would land twice).
  const addedPaths = changes.filter(([status, path]) => status === 'A' && fragment(path)).map(([, path]) => path);
  if (folded.length && addedPaths.length) throw new FoldError(`${FILE} changed and ${addedPaths.join(', ')} added: a fold PR adds no fragments. Add the fragment in a separate PR (.github#309).`);
  // Text above "## Unreleased" (the file's header) may change, but holds no
  // entries or sections; from that line down, the file must be exactly the
  // fold.
  const head = readFileSync(join(root, FILE), 'utf8');
  const lines = head.split('\n');
  const entryLike = lines.slice(0, Math.max(lines.indexOf(HEADING), 0)).find((line) => /^\s*(?:[-*+>]|<|\d+[.)]\s|#{2,}\s|[=-]{3,}\s*$)/.test(line));
  if (entryLike !== undefined) throw new FoldError(`${FILE}: the header above "${HEADING}" may hold prose only, no list item or section; got: ${entryLike}. Add entries as ${DIR}/<issue number>-<slug>.md (.github#309).`);
  const want = fromHeading(fold(atBase(FILE), folded));
  const got = fromHeading(head);
  if (got === want) return folded.length ? `${FILE} is the fold of ${folded.length} fragment(s)` : `${FILE} changed above "${HEADING}" only`;
  const how = `Add your entry as ${DIR}/<issue number>-<slug>.md instead; only a fold PR (node scripts/changelog-fold.mjs, output unchanged) changes ${FILE} from "${HEADING}" down (.github#309).`;
  if (!folded.length) throw new FoldError(`${FILE} changed from "${HEADING}" down, but no ${DIR} fragment was folded. ${how}`);
  throw new FoldError(`${FILE} is not the fold of the ${folded.length} fragment(s) this change deletes. ${how}`);
}

function fromHeading(changelog) {
  const lines = changelog.split('\n');
  const at = lines.indexOf(HEADING);
  if (at < 0) throw new FoldError(`${FILE} has no "${HEADING}" line`);
  return lines.slice(at).join('\n');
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

if (runDirectly(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    process.stdout.write(`::error::${escapeData(errorText(err))}\n`);
    process.exit(1);
  }
}
