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
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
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
    if (clean === 'package/package.json') manifests += 1;
  }
  if (manifests !== 1) throw new Error(`${file}: expected one package/package.json, found ${manifests}.`);
}

export const tarballIntegrity = (bytes) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

// tar's own warnings quote archive text (a pax header keyword): captured,
// never written raw to the log. On failure they are part of the thrown
// message, which the top-level catch encodes (.github#311).
const TAR = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] };

function readManifest(file) {
  const list = execFileSync('tar', ['-tzf', file], TAR).split('\n').filter(Boolean);
  checkEntries(list, path.basename(file));
  const raw = execFileSync('tar', ['-xOzf', file, 'package/package.json'], TAR);
  return JSON.parse(raw);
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
