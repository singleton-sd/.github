/**
 * Check the tarballs lib-publish.yml's publish job is about to write.
 *
 * Usage: node lib-publish-verify.mjs <dir with *.tgz>
 * Env: EXPECTED_NAMES (comma separated, from the plan job), VERSION.
 *
 * Caller build and pack code ran before these were made, so the privileged
 * publisher trusts nothing in them: the set of package names must be exactly
 * the planned set, every version must be VERSION, every entry must be a plain
 * one under package/ with no .git in its path, and publishConfig may only
 * name GitHub Packages (a packed registry, tag or other key could redirect
 * or retarget `npm publish`). Prints "<file>\t<name>@<version>\t<integrity>"
 * per tarball; integrity is npm's dist.integrity (sha512 of the tarball).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { runDirectly } from './run-directly.mjs';
import { errorText, escapeData } from './workflow-command.mjs';

export const REGISTRY = 'https://npm.pkg.github.com';
// Keys pnpm leaves in a packed manifest that cannot redirect where or how
// npm authenticates. Network keys (proxy, https-proxy, cafile, strict-ssl,
// ...) and per-registry auth keys stay refused.
const ALLOWED_PUBLISH_CONFIG = new Set([
  'registry',
  'access',
  'tag',
  'provenance',
  'directory',
  // pnpm-only; npm ignores them.
  'executableFiles',
  'linkDirectory',
]);

/**
 * Refuse top-level fields that change what npm publishes, whatever its flags
 * say (.github#464): it takes "tag" before --tag, and copies "dist" and
 * "deprecated" into what it sends. npm-publish-guard.sh has the same list.
 */
export function checkPublishFields(manifest) {
  for (const key of ['tag', 'dist', 'deprecated']) {
    if (Object.hasOwn(manifest, key)) throw new Error(`package.json has a top-level "${key}", which npm would use to publish: remove it.`);
  }
}

export function checkManifest(manifest, file) {
  if (!manifest || typeof manifest !== 'object') throw new Error(`${file}: package.json is not an object.`);
  const { name, version, publishConfig } = manifest;
  if (typeof name !== 'string' || !/^@singleton-sd\/[a-z0-9][a-z0-9._-]*$/.test(name)) {
    throw new Error(`${file}: name ${JSON.stringify(name)} is not an @singleton-sd/ package.`);
  }
  checkPublishFields(manifest);
  checkPublishConfig(publishConfig, file, [REGISTRY]);
  return { name, version };
}

/** publishConfig may hold only known keys, and no registry but these. */
export function checkPublishConfig(publishConfig, file, registries) {
  if (publishConfig !== undefined) {
    if (!publishConfig || typeof publishConfig !== 'object' || Array.isArray(publishConfig)) {
      throw new Error(`${file}: publishConfig must be an object.`);
    }
    for (const [key, value] of Object.entries(publishConfig)) {
      if (!ALLOWED_PUBLISH_CONFIG.has(key)) {
        throw new Error(`${file}: publishConfig.${key} is not allowed (only ${[...ALLOWED_PUBLISH_CONFIG].join(', ')}).`);
      }
      // npm would take a list too, and print only part of it.
      if (['registry', 'access', 'tag'].includes(key) && typeof value !== 'string') throw new Error(`${file}: publishConfig.${key} must be a string.`);
      if (key === 'registry' && !registries.includes(value.replace(/\/+$/, ''))) {
        throw new Error(`${file}: publishConfig.registry must be ${registries.join(' or ')}.`);
      }
      if (key === 'access' && value !== 'restricted' && value !== 'public') {
        throw new Error(`${file}: publishConfig.access must be restricted or public.`);
      }
      if (key === 'tag' && !/^[a-z][a-z0-9.-]*$/.test(value)) {
        throw new Error(`${file}: publishConfig.tag ${JSON.stringify(value)} is not a valid dist-tag.`);
      }
    }
  }
}

export function checkSet(entries, expectedNames, version) {
  const expected = String(expectedNames ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (expected.length === 0) throw new Error('EXPECTED_NAMES is empty.');
  const seen = new Set();
  for (const { file, name, version: got } of entries) {
    if (got !== version) throw new Error(`${file} is ${name}@${got}, expected version ${version}.`);
    if (!expected.includes(name)) throw new Error(`${file} is ${name}, which the plan did not select.`);
    if (seen.has(name)) throw new Error(`${name} appears in more than one tarball.`);
    seen.add(name);
  }
  const missing = expected.filter((name) => !seen.has(name));
  if (missing.length > 0) throw new Error(`No tarball for planned package(s): ${missing.join(', ')}.`);
}

// npm reads package.json after stripping the first path part, whatever the
// top folder is called, so every entry must sit under package/ and there
// must be exactly one package/package.json: then npm and this check read the
// same file.
// How macOS (APFS: case-insensitive, Unicode-normalising) and Windows
// (case-insensitive, trailing dots and spaces dropped) name a path segment.
// toUpperCase().toLowerCase() folds U+017F (long s) to s and U+212A
// (Kelvin) to k, as those file systems do. HFS+ also ignores some invisible
// code points in names (Git's CVE-2014-9390 list). NFC is defensive: no NFD
// or compatibility form of the ASCII manifest name survives the case fold.
const foldSegment = (part) =>
  part
    .replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, '')
    .toUpperCase()
    .toLowerCase()
    .normalize('NFC')
    .replace(/[. ]+$/, '');
// A Windows 8.3 short name: at most 8 characters with ~<digits>, and an
// extension of at most 3 (PACKAG~1.JSO).
const shortName = (part) => {
  const match = /^([^.]{1,6}~[0-9]{1,6})(\.[^.]{1,3})?$/.exec(part);
  return Boolean(match) && match[1].length <= 8;
};

export function checkEntries(entries, file) {
  let manifests = 0;
  for (const entry of entries) {
    // One leading ./ and one trailing / (directories) are normal tar output.
    const clean = entry.replace(/^\.\//, '').replace(/\/$/, '');
    const parts = clean.split('/');
    // No empty, '.' or '..' segment: such names normalise to another path
    // (package/./package.json is package/package.json to npm's extractor).
    if (parts.some((part) => part === '' || part === '.' || part === '..') || parts[0] !== 'package') {
      throw new Error(`${file}: entry ${JSON.stringify(entry)} is outside package/ or not a plain path.`);
    }
    // npm publish prints every entry in its "Tarball Contents" notice: no
    // control character (a lone CR the runner splits on, a NUL tar readers
    // disagree about), no backslash and no legacy `##[` command (.github#311).
    if (/[\u0000-\u001f\u007f\u0085\u2028\u2029\\]|##\[/.test(entry)) {
      throw new Error(`${file}: entry ${JSON.stringify(entry)} has a control character, a backslash or "##[".`);
    }
    // A second name that is package/package.json on macOS or Windows would
    // overwrite the checked manifest on install there, so bin, exports and
    // scripts would come from a manifest this check never read (.github#392,
    // option A: only collisions with the manifest are refused; Foo.js
    // beside foo.js stays allowed). Also refused: ':' (NTFS reads
    // package.json::$DATA as package.json; pack never writes one) and an
    // 8.3 short-name segment (PACKAG~1.JSO), which Windows may resolve to
    // another name.
    if (entry.includes(':')) throw new Error(`${file}: entry ${JSON.stringify(entry)} has a ':', which Windows reads as a stream name.`);
    const foldedParts = parts.map(foldSegment);
    // Folded first: Windows reads PACKAG~1.JSO. as PACKAG~1.JSO.
    if (foldedParts.some(shortName)) {
      throw new Error(`${file}: entry ${JSON.stringify(entry)} has an 8.3 short-name segment (~<digits>), which Windows may resolve to another file.`);
    }
    // Windows drops trailing dots and spaces: 'x/.. /package.json' is
    // package.json. A segment of only those (or of invisible characters) is
    // refused rather than resolved.
    if (foldedParts.some((part) => part === '')) {
      throw new Error(`${file}: entry ${JSON.stringify(entry)} has a segment that is empty or '.' or '..' on Windows or macOS.`);
    }
    // A package has no use for one (.github#451).
    if (foldedParts.includes('.git')) throw new Error(`${file}: entry ${JSON.stringify(entry)} is in a .git folder or is a .git file.`);
    const folded = foldedParts.join('/');
    if (clean !== 'package/package.json' && (folded === 'package/package.json' || folded.startsWith('package/package.json/'))) {
      throw new Error(`${file}: entry ${JSON.stringify(entry)} is package/package.json on a case-insensitive or Windows file system.`);
    }
    if (clean === 'package/package.json') manifests += 1;
  }
  if (manifests !== 1) throw new Error(`${file}: expected one package/package.json, found ${manifests}.`);
}

export const tarballIntegrity = (bytes) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

// The tarball is read with npm's own bundled node-tar, from the npm on PATH.
// In lib-publish's publish job that is the npm (Node 24) that runs `npm
// publish` next, so the names checked are the names npm prints and the
// manifest checked is the one it publishes (.github#311). The pack job's
// early check uses the caller's Node and npm: for an odd archive pnpm never
// makes, its tar version could judge differently, and the publish job's
// check is the one that counts.
// GNU tar and a hand-written reader both disagree with node-tar about odd
// archives (a NUL in a pax path, one zero block, a directory with a size).
// Nothing is run, so no tool prints archive text raw.
function npmFromRoot(root) {
  const manifest = path.join(root, 'package.json');
  if (!existsSync(manifest) || !existsSync(path.join(root, 'node_modules', 'tar', 'package.json'))) return null;
  const require = createRequire(manifest);
  return require(manifest).name === 'npm' ? require('tar') : null;
}

function npmTar() {
  // The npm on PATH, as bash runs `npm publish`: an install's bin/npm-cli.js.
  // A wrapper or shim named npm (corepack, Volta, a test stub) is skipped,
  // and then the npm next to this node (setup-node's layout) is used. The
  // publish job has setup-node's real npm on PATH, so the fallback only
  // reaches the pack job's early check, which is advisory (see above).
  for (const dir of String(process.env.PATH ?? '').split(path.delimiter)) {
    const bin = path.join(dir, 'npm');
    if (!dir || !existsSync(bin)) continue;
    const tar = npmFromRoot(path.resolve(path.dirname(realpathSync(bin)), '..'));
    if (tar) return tar;
  }
  const tar = npmFromRoot(path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm'));
  if (tar) return tar;
  throw new Error("npm's bundled tar was not found (npm on PATH, or next to node): it reads the tarballs as npm publish will.");
}

/**
 * [{ name, type, data }] for a .tgz, as npm reads it. strict: a node-tar
 * warning is an error. An entry node-tar skips (a type it doesn't know) is
 * refused too: nothing here would check it, and another extractor might
 * write it as a file.
 */
export function tarEntries(file) {
  const tar = npmTar();
  const entries = [];
  let failure = null;
  // tar 7 (npm 11) exports Parser; tar 6 (npm 10, Node 20 and 22) exports Parse.
  const parser = new (tar.Parser ?? tar.Parse)({ strict: true });
  parser.on('entry', (entry) => {
    const chunks = [];
    entry.on('data', (chunk) => chunks.push(chunk));
    entries.push({ name: entry.path, type: entry.type, chunks });
  });
  parser.on('ignoredEntry', (entry) => {
    failure ??= new Error(`entry ${JSON.stringify(entry.path)} has a tar type npm's tar skips (${JSON.stringify(entry.type)}).`);
  });
  parser.on('error', (error) => {
    failure ??= error;
  });
  parser.end(readFileSync(file));
  if (failure) throw failure;
  return entries.map(({ name, type, chunks }) => ({ name, type, data: Buffer.concat(chunks) }));
}

// Other installers (pnpm, yarn, GNU tar) read the published bytes with their
// own tar readers, and readers disagree about odd archives: a '0' entry named
// x/ is a size-0 directory to node-tar, whose data it then reads as headers.
// So the archive must also have exactly the shape pnpm pack and npm pack
// write, which every reader reads the same way (.github#311): ustar headers
// with octal fields, only files ('0'), empty directories ('5') and pax headers
// ('x', strict records, a few keys), no links or GNU extensions, no duplicate names,
// and only zero blocks after the last entry. Returns the names and the
// bytes of package/package.json, which must equal node-tar's.
const PROFILE_PAX_KEYS = new Set(['path', 'size', 'mtime', 'atime', 'ctime']);
const utf8 = new TextDecoder('utf-8', { fatal: true });

// npm leaves uid and gid empty (all NUL), which every reader takes as 0.
function profileNumber(header, start, length, label, optional = false) {
  const text = header.subarray(start, start + length).toString('latin1');
  if (optional && /^\0+$/.test(text)) return 0;
  const match = /^ *([0-7]+)[ \0]+$/.exec(text);
  if (!match) throw new Error(`the tar header ${label} field is not octal.`);
  return Number.parseInt(match[1], 8);
}

function profileString(header, start, length) {
  const field = header.subarray(start, start + length);
  const end = field.indexOf(0);
  if (end >= 0 && field.subarray(end).some((byte) => byte !== 0)) throw new Error('a tar header name field has bytes after its end.');
  return utf8.decode(field.subarray(0, end < 0 ? field.length : end));
}

function profilePax(data) {
  if (data.length > 65536) throw new Error('a pax header is larger than 64 KiB.');
  const keys = {};
  for (let at = 0; at < data.length; ) {
    const space = data.indexOf(0x20, at);
    const digits = space < 0 ? '' : data.subarray(at, space).toString('latin1');
    const length = /^[1-9][0-9]*$/.test(digits) ? Number(digits) : 0;
    const record = data.subarray(at, at + length);
    const newline = record.indexOf(0x0a);
    if (!length || record.length !== length || newline !== length - 1) throw new Error('a pax header record is malformed.');
    const body = utf8.decode(record.subarray(space - at + 1, length - 1));
    const eq = body.indexOf('=');
    const key = eq < 0 ? body : body.slice(0, eq);
    if (eq < 0 || !PROFILE_PAX_KEYS.has(key) || key in keys) throw new Error(`pax header key ${JSON.stringify(key)} is not allowed.`);
    keys[key] = body.slice(eq + 1);
    // Deliberately tighter than GNU tar, which refuses a malformed or
    // out-of-range number (2^63 and up: exit 2): pack writes seconds, maybe
    // fractional, well inside 12.9 digits (.github#393).
    if (key !== 'path' && !/^[0-9]{1,12}(\.[0-9]{1,9})?$/.test(keys[key])) {
      throw new Error(`pax ${key} ${JSON.stringify(keys[key])} is not a plain number of at most 12.9 digits.`);
    }
    at += length;
  }
  return keys;
}

export function profileEntries(gz) {
  const tar = gunzipSync(gz);
  const names = [];
  let manifest = null;
  let pax = null;
  let at = 0;
  for (;;) {
    const header = tar.subarray(at, at + 512);
    if (header.length !== 512) throw new Error('the tar archive is truncated.');
    if (header.every((byte) => byte === 0)) break;
    // pnpm's reader ends the archive at a header whose name starts with NUL.
    if (header[0] === 0) throw new Error('a tar header has an empty name.');
    if (header.subarray(257, 265).toString('latin1') !== 'ustar\u000000') throw new Error('a tar header is not POSIX ustar.');
    for (const [start, length, label] of [[100, 8, 'mode'], [108, 8, 'uid'], [116, 8, 'gid'], [136, 12, 'mtime']]) {
      profileNumber(header, start, length, label, true);
    }
    const size = profileNumber(header, 124, 12, 'size');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 32 : header[i];
    if (profileNumber(header, 148, 8, 'checksum') !== sum) throw new Error('a tar header checksum is wrong.');
    const data = tar.subarray(at + 512, at + 512 + size);
    if (data.length !== size) throw new Error('the tar archive is truncated in an entry\'s data.');
    at += 512 + Math.ceil(size / 512) * 512;
    const flag = String.fromCharCode(header[156]);
    if (flag === 'x' && !pax) {
      pax = profilePax(data);
      continue;
    }
    // A directory ('5') only with no data, so readers agree where the next
    // header starts.
    if (flag !== '0' && !(flag === '5' && size === 0 && pax?.size === undefined)) {
      throw new Error(`tar entry type ${JSON.stringify(flag)} (size ${size}) is not one pnpm or npm pack writes.`);
    }
    const prefix = profileString(header, 345, 155);
    const short = profileString(header, 0, 100);
    const name = pax?.path ?? (prefix ? `${prefix}/${short}` : short);
    if (pax?.size !== undefined && pax.size !== String(size)) throw new Error('a pax size differs from its header.');
    // Exact names: collisions on case-insensitive or Windows file systems
    // are .github#392.
    if (name.endsWith('/') !== (flag === '5') || names.includes(name)) {
      throw new Error(`entry ${JSON.stringify(name)} is a duplicate, or a directory without the directory type.`);
    }
    // pnpm strips the first segment at a '/', npm's tar strips it whole:
    // a file needs a path under package/.
    if (flag === '0' && !/^[^/]+\/./.test(name)) throw new Error(`file ${JSON.stringify(name)} is not under a folder.`);
    // Pack never writes ./ (tar readers strip it, npm's and pnpm's don't).
    if (name.startsWith('./')) throw new Error(`entry ${JSON.stringify(name)} starts with ./.`);
    names.push(name);
    if (name === 'package/package.json') manifest = data;
    pax = null;
  }
  if (pax) throw new Error('a pax header has no entry.');
  // A path that is a file and also a folder of another entry (x and x/, or
  // x and x/y): installers resolve that differently.
  const files = new Set(names.filter((entry) => !entry.endsWith('/')));
  for (const entry of names) {
    const parts = entry.replace(/\/$/, '').split('/');
    for (let i = 1; i <= parts.length; i += 1) {
      const prefix = parts.slice(0, i).join('/');
      if (prefix !== entry && files.has(prefix)) throw new Error(`${JSON.stringify(prefix)} is a file and also a folder in ${JSON.stringify(entry)}.`);
    }
  }
  if (tar.length - at < 1024 || tar.subarray(at).some((byte) => byte !== 0)) {
    throw new Error('the tar archive does not end with only zero blocks.');
  }
  return { names, manifest };
}

// The pack-profile reader and npm's tar must list the same entries, in order,
// and read the same package/package.json bytes (.github#311). No well-formed
// archive differs today; this is the backstop if one reader changes
// (.github#393). Returns npm's manifest entry.
export function checkReadersAgree(name, profile, entries) {
  const listed = entries.map((entry) => entry.name);
  if (profile.names.length !== listed.length || profile.names.some((entry, i) => entry !== listed[i])) {
    throw new Error(`${name}: tar readers list different entries; an archive they read differently is refused.`);
  }
  // Normalised as checkEntries does, which found exactly one.
  const manifest = entries.find((entry) => entry.name.replace(/^\.\//, '').replace(/\/$/, '') === 'package/package.json');
  if (!manifest || manifest.type === 'Directory') throw new Error(`${name}: package/package.json is not a file.`);
  if (!profile.manifest?.equals(manifest.data)) throw new Error(`${name}: tar readers read different package/package.json bytes.`);
  return manifest;
}

export function readManifest(file) {
  const name = path.basename(file);
  let entries;
  try {
    entries = tarEntries(file);
  } catch (error) {
    throw new Error(`${name}: npm's tar can't read it (${errorText(error)}).`);
  }
  for (const entry of entries) {
    if (entry.type !== 'File' && entry.type !== 'OldFile' && entry.type !== 'Directory') {
      throw new Error(`${name}: entry ${JSON.stringify(entry.name)} is a ${entry.type} (only files and directories).`);
    }
  }
  checkEntries(
    entries.map((entry) => entry.name),
    name,
  );
  let profile;
  try {
    profile = profileEntries(readFileSync(file));
  } catch (error) {
    throw new Error(`${name}: not shaped like pnpm or npm pack output: ${errorText(error)}`);
  }
  const manifest = checkReadersAgree(name, profile, entries);
  try {
    return JSON.parse(manifest.data.toString('utf8'));
  } catch (error) {
    throw new Error(`${name}: package/package.json is not valid JSON (${errorText(error)}).`);
  }
}

// Each output line is "<file>\t<spec>\t<integrity>", read by the publish
// loop: a tab, CR or LF in a caller-made file name would add a column or a
// row (.github#311). pnpm pack names look like singleton-sd-ui-1.2.3.tgz.
export function checkFileName(name) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._@+-]*\.tgz$/.test(name)) {
    throw new Error(`tarball name ${JSON.stringify(name)} is not a plain file name (letters, digits, '.', '_', '@', '+', '-').`);
  }
  return name;
}

function main() {
  const dir = process.argv[2];
  if (!dir) throw new Error('usage: lib-publish-verify.mjs <dir>');
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.tgz'))
    .map(checkFileName)
    .sort();
  const entries = files.map((name) => {
    const file = path.join(dir, name);
    return { file: name, ...checkManifest(readManifest(file), name), path: file };
  });
  checkSet(entries, process.env.EXPECTED_NAMES, process.env.VERSION);
  for (const entry of entries) {
    process.stdout.write(`${entry.path}\t${entry.name}@${entry.version}\t${tarballIntegrity(readFileSync(entry.path))}\n`);
  }
}

if (runDirectly(import.meta.url)) {
  try {
    main();
  } catch (error) {
    // Caller-made manifests and names end up in these messages: one encoded
    // line, so a CR or LF can't start a workflow command (.github#311).
    console.error(`::error::${escapeData(errorText(error))}`);
    process.exit(1);
  }
}
