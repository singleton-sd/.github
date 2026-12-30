/**
 * Check a downloaded artifact before anything in a token job reads it
 * (.github#440 step 2, .github#449).
 *
 * Usage: node verify-artifacts.mjs   (no arguments: one is refused)
 * Env:
 *   RUNNER_TEMP       set by the runner.
 *   ARTIFACT_DIR      the folder download-artifact wrote, somewhere below
 *                     RUNNER_TEMP and never RUNNER_TEMP itself.
 *   ARTIFACT_ARCHIVE  optional: a .tar, .tgz or .tar.gz at the top of
 *                     ARTIFACT_DIR, by file name. It is unpacked into a new
 *                     folder, whose path goes to GITHUB_OUTPUT as `dir`.
 *                     Leave it unset for no archive: an empty value is
 *                     refused, since a missing job output is empty. An
 *                     archive it does not name is not looked into.
 *
 * Exits 0 or 1. The result holds only while nothing writes to these folders:
 * no process of an earlier step may still run, and no step may write there
 * before the read. After an error the artifact, and maybe a partly written
 * verified-* folder, are still in RUNNER_TEMP, so an `if: always()` step must
 * not read them.
 *
 * Limits: an archive unpacks to at most 1 GiB and 100,000 files and folders,
 * and a path in it has at most 64 parts.
 *
 * An untrusted build job made these bytes. This says nothing about what is
 * in the files; it refuses a tree whose shape could make a later step read
 * or write somewhere else:
 *   - links (symbolic, and hard links by link count), devices, FIFOs, sockets;
 *   - setuid and setgid bits;
 *   - a .git, .gitattributes or .gitmodules part, also as macOS and Windows
 *     spell it;
 *   - names that differ only in case or Unicode form, names that are not
 *     UTF-8, and names with a control character, a backslash, a colon (a
 *     stream name on Windows) or `##[`.
 * An archive is read whole and checked before the first write. Only what
 * every tar reader reads the same way is accepted: ustar or GNU headers with
 * plain files and folders. Pax and GNU long-name entries are refused, since
 * they can rename the entry after them: pack with `tar --format=ustar`.
 * `npm pack` writes a pax entry for any name that is not ASCII, and for one
 * too long for the ustar fields, so such a package is refused too.
 *
 * Node's standard library only, and it starts no process: it runs in jobs
 * with a write token.
 */
import { appendFileSync, closeSync, constants, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, statSync, writeSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { runDirectly } from './run-directly.mjs';
import { errorText, escapeData } from './workflow-command.mjs';

const BLOCK = 512;
const ZEROS = Buffer.alloc(BLOCK);
/** Most bytes an archive may unpack to. All of it is held in memory, and a .tgz needs about twice as much. */
export const MAX_UNPACKED = 2 ** 30;
/**
 * Most files and folders an archive may make, counting each folder that is
 * only named by what is in it, and most parts in one path: a few bytes of
 * archive can name very many folders.
 */
export const MAX_ENTRIES = 100_000;
const MAX_DEPTH = 64;
/** A name for a message, with the characters a log shows wrongly or not at all escaped too. */
const quote = (text) =>
  JSON.stringify(text).replace(/[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/**
 * A name as macOS and Windows compare it: invisible code points dropped, one
 * case, one Unicode form (also before the case change: it depends on the order
 * of combining marks), no trailing dots or spaces (scripts/lib-publish-verify.mjs).
 * Lower, upper, lower: capital sharp s only meets ss that way. Dotless i
 * (U+0131) is a letter of its own, but its upper case is I, so it is left out.
 */
const fold = (part) =>
  part
    .replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, '')
    .normalize('NFD')
    .replace(/[^\u0131]+/g, (run) => run.toLowerCase().toUpperCase().toLowerCase())
    .normalize('NFC')
    .replace(/[. ]+$/, '');

/**
 * `.git` and the files git reads its settings from, with their Windows short
 * names (git~1, and git's own list: gi7eba~1 for .gitmodules, gi7d29~1 for
 * .gitattributes, or less of either before the ~ in 8 characters, as
 * gi7eb~10). Windows ignores dots and spaces at the end of a name, and `:`
 * starts a stream name.
 */
const GIT_PART = /^(\.git|\.gitattributes|\.gitmodules|(git|gitatt|gitmod|gi7eba|gi7d29)~[0-9]+|(?=.{8}[. ]*(:|$))(g(i(7(e(ba?)?|d(29?)?)?)?)?)?~[1-9][0-9]*)[. ]*(:|$)/;

function decodeName(bytes, where) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`the name ${quote(Buffer.from(bytes).toString('latin1'))} in ${where} is not UTF-8 (shown as Latin-1).`);
  }
}

/** Refuse one path part. shown is the whole path, for the message. */
function checkPart(part, shown) {
  if (part === '' || part === '.' || part === '..') throw new Error(`${quote(shown)} is not a plain relative path.`);
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\\]|##\[/.test(part)) {
    throw new Error(`${quote(shown)} has a control character, a backslash or "##[" in its name.`);
  }
  const folded = fold(part);
  if (folded === '') throw new Error(`${quote(shown)} has a name of only dots, spaces or invisible characters.`);
  if (GIT_PART.test(folded)) throw new Error(`${quote(shown)} has a part git reads as its own (.git, .gitattributes or .gitmodules).`);
  if (part.includes(':')) throw new Error(`${quote(shown)} has a colon in its name, which starts a stream name on Windows.`);
}

function checkMode(mode, shown) {
  if (mode & 0o6000) throw new Error(`${quote(shown)} has a setuid or setgid bit.`);
}

/** Walk dir without following links. Returns the number of files; throws on the first thing refused. */
export function verifyTree(dir) {
  let files = 0;
  const pending = [''];
  while (pending.length > 0) {
    const parent = pending.pop();
    const seen = new Map();
    for (const bytes of readdirSync(path.join(dir, parent), { encoding: 'buffer' })) {
      const name = decodeName(bytes, parent === '' ? 'the artifact' : quote(parent));
      const rel = parent === '' ? name : `${parent}/${name}`;
      checkPart(name, rel);
      const other = seen.get(fold(name));
      if (other !== undefined) throw new Error(`${quote(rel)} and ${quote(other)} are one name on some file systems.`);
      seen.set(fold(name), rel);
      const stat = lstatSync(path.join(dir, rel));
      if (stat.isSymbolicLink()) throw new Error(`${quote(rel)} is a symbolic link.`);
      checkMode(stat.mode, rel);
      if (stat.isDirectory()) {
        pending.push(rel);
      } else if (!stat.isFile()) {
        throw new Error(`${quote(rel)} is not a plain file or folder.`);
      } else if (stat.nlink !== 1) {
        throw new Error(`${quote(rel)} is a hard link (${stat.nlink} links).`);
      } else {
        files += 1;
      }
    }
  }
  return files;
}

/** An octal header field: digits, then only NULs or spaces. Base-256 numbers are refused. */
function octal(field, label) {
  const match = /^ *([0-7]+)[ \0]*$/.exec(field.toString('latin1'));
  if (!match) throw new Error(`a tar header has a ${label} that is not octal.`);
  return Number.parseInt(match[1], 8);
}

/** A NUL-padded text field; bytes after the first NUL are refused. */
function text(field, label) {
  const end = field.indexOf(0);
  if (end >= 0 && field.subarray(end).some((byte) => byte !== 0)) throw new Error(`a tar header has bytes after the end of its ${label}.`);
  return field.subarray(0, end < 0 ? field.length : end);
}

/** The entries of a tar, all checked: [{ rel, directory, mode, data }]. */
export function readTar(tar, maxEntries = MAX_ENTRIES) {
  const entries = [];
  // Folded path -> { rel, kind }: kind is file, folder, or parent for a folder only named by what is in it.
  const seen = new Map();
  const claim = (key, rel, kind) => {
    const other = seen.get(key);
    if (other === undefined) {
      if (seen.size === maxEntries) throw new Error(`the archive makes more than ${maxEntries} files and folders.`);
      return seen.set(key, { rel, kind });
    }
    if (other.rel !== rel) throw new Error(`${quote(rel)} and ${quote(other.rel)} are one name on some file systems.`);
    if (kind === 'parent' && other.kind !== 'file') return undefined;
    if (kind === 'folder' && other.kind === 'parent') return seen.set(key, { rel, kind });
    throw new Error(`${quote(rel)} is in the archive more than once.`);
  };
  let top = false;
  let at = 0;
  for (;;) {
    if (at + BLOCK > tar.length) throw new Error('the archive ends early: it has no end-of-archive block.');
    const header = tar.subarray(at, at + BLOCK);
    if (header.equals(ZEROS)) break;
    let sum = 0;
    for (let i = 0; i < BLOCK; i += 1) sum += i >= 148 && i < 156 ? 32 : header[i];
    if (octal(header.subarray(148, 156), 'checksum') !== sum) throw new Error('a tar header has a wrong checksum.');
    const magic = header.subarray(257, 265).toString('latin1');
    if (magic !== 'ustar\x0000' && magic !== 'ustar  \0') throw new Error('a tar header is neither ustar nor GNU.');
    // In a GNU header these bytes are times and sparse maps, not a name prefix.
    const rest = header.subarray(345, BLOCK);
    if (magic === 'ustar  \0' && rest.some((byte) => byte !== 0)) throw new Error('a GNU tar header uses its extra fields.');
    const prefix = decodeName(text(header.subarray(345, 500), 'name prefix'), 'the archive');
    const shown = (prefix === '' ? '' : `${prefix}/`) + decodeName(text(header.subarray(0, 100), 'name'), 'the archive');
    const type = String.fromCharCode(header[156]);
    if (!['0', '\0', '5'].includes(type)) {
      const why = { 1: 'a hard link', 2: 'a symbolic link', 3: 'a device', 4: 'a device', 6: 'a FIFO' }[type];
      throw new Error(`the archive entry ${quote(shown)} is ${why ?? `of type ${quote(type)} (a pax or GNU extension? pack with tar --format=ustar)`}: only plain files and folders are allowed.`);
    }
    if (text(header.subarray(157, 257), 'link name').length > 0) throw new Error(`${quote(shown)} has a link name.`);
    const mode = octal(header.subarray(100, 108), 'mode');
    const size = octal(header.subarray(124, 136), 'size');
    const directory = type === '5';
    if (directory && size !== 0) throw new Error(`${quote(shown)} is a folder with data.`);
    const data = tar.subarray(at + BLOCK, at + BLOCK + size);
    if (data.length !== size) throw new Error(`the archive ends inside ${quote(shown)}.`);
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    checkMode(mode, shown);
    // `tar -C dir .` writes ./ first, and ./ before each name.
    if (directory && (shown === './' || shown === '.')) {
      if (top) throw new Error(`${quote(shown)} is in the archive more than once.`);
      top = true;
      continue;
    }
    const parts = (directory ? shown.replace(/\/$/, '') : shown).replace(/^\.\//, '').split('/');
    if (parts.length > MAX_DEPTH) throw new Error(`${quote(shown)} is more than ${MAX_DEPTH} folders deep.`);
    let key = '';
    let rel = '';
    for (const [i, part] of parts.entries()) {
      checkPart(part, shown);
      key += `${i === 0 ? '' : '/'}${fold(part)}`;
      rel += `${i === 0 ? '' : '/'}${part}`;
      claim(key, rel, i < parts.length - 1 ? 'parent' : directory ? 'folder' : 'file');
    }
    entries.push({ rel, directory, mode, data });
  }
  for (; at < tar.length; at += BLOCK) {
    const block = tar.subarray(at, at + BLOCK);
    if (!block.equals(ZEROS.subarray(0, block.length))) throw new Error('the archive has data after its end.');
  }
  return entries;
}

/** Every byte of a gzip file, or an error: node stops quietly at anything after the last member it can read. */
function gunzipWhole(raw, maxBytes) {
  const { buffer, engine } = gunzipSync(raw, { maxOutputLength: maxBytes, info: true });
  if (engine.bytesWritten !== raw.length) throw new Error('the archive has data after its gzip end.');
  return buffer;
}

/** Read the archive, check it whole, then write it into a new folder below temp. Returns that folder. */
export function unpack(archive, temp, maxBytes = MAX_UNPACKED) {
  const stat = lstatSync(archive, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new Error(stat ? 'not a file.' : 'no such file in ARTIFACT_DIR.');
  if (stat.size > maxBytes) throw new Error(`the archive is larger than ${maxBytes} bytes.`);
  const raw = readFileSync(archive);
  const gzip = raw[0] === 0x1f && raw[1] === 0x8b;
  const entries = readTar(gzip ? gunzipWhole(raw, maxBytes) : raw);
  const out = mkdtempSync(path.join(temp, 'verified-'));
  for (const { rel, directory, mode, data } of entries) {
    const target = path.join(out, rel);
    mkdirSync(directory ? target : path.dirname(target), { recursive: true });
    if (directory) continue;
    const fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode & 0o111 ? 0o755 : 0o644);
    try {
      for (let done = 0; done < data.length; ) done += writeSync(fd, data, done);
    } finally {
      closeSync(fd);
    }
  }
  return out;
}

/** ARTIFACT_DIR as a real folder strictly below RUNNER_TEMP, with no link on the way. */
function artifactDir(env) {
  const temp = env.RUNNER_TEMP ?? '';
  const dir = env.ARTIFACT_DIR ?? '';
  for (const [name, value] of [['RUNNER_TEMP', temp], ['ARTIFACT_DIR', dir]]) {
    if (value === '') throw new Error(`${name} is not set.`);
    if (!path.isAbsolute(value) || /[\u0000-\u001f\u007f]/.test(value)) throw new Error(`${name} must be an absolute path with no control character.`);
  }
  // New subfolders inherit the bit, so a clean artifact would be blamed for it.
  if ((statSync(temp, { throwIfNoEntry: false })?.mode & 0o2000) !== 0) throw new Error('RUNNER_TEMP itself has the setgid bit. Clear it on the runner.');
  const rel = path.relative(temp, dir);
  if (path.resolve(dir) !== dir || rel === '' || rel === '..' || rel.startsWith('../') || rel.startsWith('_')) {
    throw new Error(`ARTIFACT_DIR ${quote(dir)} must be a plain path to a folder below RUNNER_TEMP, not RUNNER_TEMP itself or one of the runner's own folders (_*).`);
  }
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`ARTIFACT_DIR ${quote(dir)} is not a folder.`);
  if (realpathSync(dir) !== path.join(realpathSync(temp), rel)) throw new Error(`ARTIFACT_DIR ${quote(dir)} goes through a symbolic link.`);
  return { temp, dir };
}

/** Run fn, and put the archive's name in front of any error. */
function naming(archive, fn) {
  try {
    return fn();
  } catch (error) {
    throw new Error(`${archive}: ${errorText(error)}`, { cause: error });
  }
}

export function main(env = process.env, log = console.log, unpackTo = unpack, args = []) {
  if (args.length > 0) throw new Error('verify-artifacts.mjs takes no arguments: set ARTIFACT_DIR.');
  const { temp, dir } = artifactDir(env);
  const archive = env.ARTIFACT_ARCHIVE;
  if (archive === '') throw new Error('ARTIFACT_ARCHIVE is set but empty. Leave it unset when there is no archive.');
  const files = verifyTree(dir);
  if (files === 0) throw new Error(`ARTIFACT_DIR ${quote(dir)} holds no files.`);
  log(`Checked ${files} file(s) in the artifact.`);
  if (archive === undefined) return;
  if (!/^[A-Za-z0-9_][A-Za-z0-9._+-]*\.(tar|tgz|tar\.gz)$/.test(archive)) throw new Error(`ARTIFACT_ARCHIVE ${quote(archive)} must be the file name of a .tar, .tgz or .tar.gz in ARTIFACT_DIR.`);
  if (!env.GITHUB_OUTPUT) throw new Error('GITHUB_OUTPUT is not set.');
  const out = naming(archive, () => unpackTo(path.join(dir, archive), temp));
  const unpacked = naming(archive, () => verifyTree(out));
  if (unpacked === 0) throw new Error(`${archive} holds no files.`);
  appendFileSync(env.GITHUB_OUTPUT, `dir=${out}\n`);
  log(`Checked and unpacked ${unpacked} file(s) from ${archive}.`);
}

if (runDirectly(import.meta.url)) {
  try {
    main(process.env, console.log, unpack, process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${escapeData(errorText(error))}`);
    process.exitCode = 1;
  }
}
