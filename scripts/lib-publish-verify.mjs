/**
 * Check the tarballs lib-publish.yml's publish job is about to write.
 *
 * Usage: node lib-publish-verify.mjs <dir with *.tgz>
 * Env: EXPECTED_NAMES (comma separated, from the plan job), VERSION.
 *
 * Caller build and pack code ran before these were made, so the privileged
 * publisher trusts nothing in them: the set of package names must be exactly
 * the planned set, every version must be VERSION, and publishConfig may only
 * name GitHub Packages (a packed registry, tag or other key could redirect
 * or retarget `npm publish`). Prints "<file>\t<name>@<version>\t<integrity>"
 * per tarball; integrity is npm's dist.integrity (sha512 of the tarball).
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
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

export function checkManifest(manifest, file) {
  if (!manifest || typeof manifest !== 'object') throw new Error(`${file}: package.json is not an object.`);
  const { name, version, publishConfig } = manifest;
  if (typeof name !== 'string' || !/^@singleton-sd\/[a-z0-9][a-z0-9._-]*$/.test(name)) {
    throw new Error(`${file}: name ${JSON.stringify(name)} is not an @singleton-sd/ package.`);
  }
  if (publishConfig !== undefined) {
    if (!publishConfig || typeof publishConfig !== 'object' || Array.isArray(publishConfig)) {
      throw new Error(`${file}: publishConfig must be an object.`);
    }
    for (const [key, value] of Object.entries(publishConfig)) {
      if (!ALLOWED_PUBLISH_CONFIG.has(key)) {
        throw new Error(`${file}: publishConfig.${key} is not allowed (only ${[...ALLOWED_PUBLISH_CONFIG].join(', ')}).`);
      }
      if (key === 'registry' && String(value).replace(/\/+$/, '') !== REGISTRY) {
        throw new Error(`${file}: publishConfig.registry must be ${REGISTRY}.`);
      }
      if (key === 'access' && value !== 'restricted' && value !== 'public') {
        throw new Error(`${file}: publishConfig.access must be restricted or public.`);
      }
      if (key === 'tag' && !/^[a-z][a-z0-9.-]*$/.test(String(value))) {
        throw new Error(`${file}: publishConfig.tag ${JSON.stringify(value)} is not a valid dist-tag.`);
      }
    }
  }
  return { name, version };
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
    if (clean === 'package/package.json') manifests += 1;
  }
  if (manifests !== 1) throw new Error(`${file}: expected one package/package.json, found ${manifests}.`);
}

export const tarballIntegrity = (bytes) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

// The tarball is read here, not with GNU tar: npm reads it with node-tar,
// and the two disagree about odd archives (GNU tar cuts a pax path at a NUL,
// node-tar drops the NUL and keeps the rest). Anything this reader can't be
// sure node-tar reads the same way is refused (.github#311): only plain
// files and directories, only pax keys pnpm and npm write (a size is honoured), no GNU long names
// or global headers. Nothing is run, so no tool prints archive text raw.
const PAX_KEYS = new Set(['path', 'size', 'mtime', 'atime', 'ctime', 'mode', 'uid', 'gid', 'uname', 'gname', 'comment', 'charset']);

function octal(header, start, length, file) {
  const field = header.subarray(start, start + length);
  const text = field.toString('latin1').replace(/[\0 ]+$/, '').replace(/^ +/, '');
  if (field[0] & 0x80 || !/^[0-7]*$/.test(text)) throw new Error(`${file}: a tar header number is not octal.`);
  return text === '' ? 0 : Number.parseInt(text, 8);
}

function cString(header, start, length) {
  const field = header.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? field.length : end).toString('utf8');
}

function parsePax(data, file) {
  const keys = {};
  for (let at = 0; at < data.length; ) {
    const space = data.indexOf(0x20, at);
    const length = Number(data.subarray(at, space).toString('latin1'));
    const record = data.subarray(at, at + length);
    if (space < 0 || !Number.isInteger(length) || length <= 0 || record.length !== length || record[length - 1] !== 0x0a) {
      throw new Error(`${file}: a pax header is malformed.`);
    }
    const body = record.subarray(space - at + 1, length - 1);
    const eq = body.indexOf(0x3d);
    const key = body.subarray(0, eq < 0 ? body.length : eq).toString('utf8');
    if (eq < 0 || !PAX_KEYS.has(key)) throw new Error(`${file}: pax header key ${JSON.stringify(key)} is not allowed.`);
    keys[key] = body.subarray(eq + 1).toString('utf8');
    at += length;
  }
  return keys;
}

/** [{ name, type: 'file' | 'dir', data }] for a .tgz's bytes. */
export function tarEntries(gz, file) {
  const tar = gunzipSync(gz);
  const entries = [];
  let pax = null;
  for (let at = 0; ; ) {
    const header = tar.subarray(at, at + 512);
    if (header.length !== 512) throw new Error(`${file}: the tar archive is truncated.`);
    if (header.every((byte) => byte === 0)) break;
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 32 : header[i];
    if (sum !== octal(header, 148, 8, file)) throw new Error(`${file}: a tar header checksum is wrong.`);
    // A pax size wins over the header's, as in node-tar (npm and pnpm write
    // one with a long path).
    let size = octal(header, 124, 12, file);
    if (pax?.size !== undefined) {
      if (!/^[0-9]+$/.test(pax.size)) throw new Error(`${file}: a pax size is not a number.`);
      size = Number(pax.size);
    }
    const data = tar.subarray(at + 512, at + 512 + size);
    if (data.length !== size) throw new Error(`${file}: the tar archive is truncated.`);
    at += 512 + Math.ceil(size / 512) * 512;
    const flag = String.fromCharCode(header[156]);
    if (flag === 'x') {
      if (pax) throw new Error(`${file}: two pax headers in a row.`);
      pax = parsePax(data, file);
      continue;
    }
    const type = flag === '0' || flag === '\0' ? 'file' : flag === '5' ? 'dir' : null;
    if (!type) throw new Error(`${file}: tar entry type ${JSON.stringify(flag)} is not allowed (only files and directories).`);
    // POSIX ustar has a prefix field; GNU format uses those bytes for other data.
    const prefix = header.subarray(257, 263).toString('latin1') === 'ustar\0' ? cString(header, 345, 155) : '';
    const short = cString(header, 0, 100);
    entries.push({ name: pax?.path ?? (prefix ? `${prefix}/${short}` : short), type, data });
    pax = null;
  }
  if (pax) throw new Error(`${file}: a pax header has no entry.`);
  return entries;
}

function readManifest(file) {
  const name = path.basename(file);
  const entries = tarEntries(readFileSync(file), name);
  checkEntries(
    entries.map((entry) => entry.name),
    name,
  );
  // Normalised as checkEntries does, which found exactly one.
  const manifest = entries.find((entry) => entry.name.replace(/^\.\//, '').replace(/\/$/, '') === 'package/package.json');
  if (manifest.type !== 'file') throw new Error(`${name}: package/package.json is not a file.`);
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
