#!/usr/bin/env node
// Helpers for assets-publish.yml (.github#112). The jobs that hold
// id-token: write run no caller code: only Node's standard library, this
// repository's scripts and the tar reader of the npm installed with Node.
//
//   plan            (build job) check the release tag against package.json and
//                   the checked-out commit; print name, version, file names
//   verify          (npm and pages jobs) check the downloaded artifact: exact
//                   file list, tarball entries and package.json, checksum
//   sync-pages SITE DIST VERSION
//                   (pages job) make SITE (a gh-pages checkout) hold DIST at the
//                   root and an immutable copy at releases/VERSION/; the root
//                   stays when releases/ already holds a higher version
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { REGISTRY, checkPublishConfig, checkPublishFields, readManifest } from './lib-publish-verify.mjs';
import { runDirectly } from './run-directly.mjs';
import { errorText, escapeData } from './workflow-command.mjs';

export const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
// Kept at the gh-pages root when the latest catalog is replaced.
export const KEEP_AT_ROOT = new Set(['.git', 'releases', 'CNAME', '.nojekyll']);
// A catalog may ship its own CNAME or .nojekyll (it then wins at the root);
// it may not ship the snapshot directory or a git directory.
export const RESERVED_IN_DIST = new Set(['.git', 'releases']);

export class PublishError extends Error {}
const fail = (msg) => {
  throw new PublishError(msg);
};

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** npm pack's file name for a package: @scope/name@1.2.3 -> scope-name-1.2.3.tgz */
export const tarballName = (name, version) => `${name.replace(/^@/, '').replace(/\//g, '-')}-${version}.tgz`;

export const archiveName = (repository, version) => `${basename(repository)}-${version}.tar.gz`;

/**
 * Check what the build job is about to package. On a real run the tag must be
 * v<package.json version> and the checkout must be release-version's commit
 * for it, on the default branch.
 */
export function plan({ cwd, packageDir = '.', tag = '', dryRun = false, repository, defaultBranch = 'main' }) {
  if (!repository) fail('GITHUB_REPOSITORY is not set.');
  const dir = resolve(cwd, packageDir);
  const rel = relative(cwd, dir);
  if (rel.startsWith('..') || resolve(packageDir) === packageDir) fail(`working_directory '${packageDir}' must stay inside the repository.`);
  const pkgPath = join(dir, 'package.json');
  if (!existsSync(pkgPath)) fail(`${join(packageDir, 'package.json')} does not exist.`);
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const { name, version } = pkg;
  if (typeof name !== 'string' || !/^@[a-z0-9-]+\/[a-z0-9._-]+$|^[a-z0-9._-]+$/.test(name)) fail(`package.json name '${name}' is not a valid npm name.`);
  if (pkg.private === true) fail(`package.json is private: an assets package is published to npm.`);
  if (typeof version !== 'string' || !SEMVER.test(version)) fail(`package.json version '${version}' is not a stable X.Y.Z version.`);
  if (!dryRun) {
    if (tag !== `v${version}`) fail(`Tag '${tag}' is not v${version} (package.json at the checked-out commit).`);
    const subject = git(cwd, ['log', '-1', '--format=%s', 'HEAD']);
    if (subject !== `chore(release): ${tag} [skip ci]`) fail(`HEAD is not release-version's commit for ${tag} (subject: '${subject}').`);
    try {
      git(cwd, ['merge-base', '--is-ancestor', 'HEAD', `refs/remotes/origin/${defaultBranch}`]);
    } catch {
      fail(`${tag} is not on ${defaultBranch}.`);
    }
  }
  return { name, version, tarball: tarballName(name, version), archive: archiveName(repository, version) };
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/**
 * The artifact must hold exactly: the npm tarball, the catalog archive and its
 * .sha256, and site/ (the built catalog). The tarball must hold only plain
 * package/ entries, and its package.json the planned name and version and
 * nothing that changes where or how npm publishes.
 */
export function verify({ dir, name, version, tarball, archive }) {
  if (!SEMVER.test(version || '')) fail(`Planned version '${version}' is not X.Y.Z.`);
  if (tarball !== tarballName(name, version)) fail(`Tarball '${tarball}' is not ${tarballName(name, version)}.`);
  const want = [archive, `${archive}.sha256`, 'site', tarball].sort();
  const got = readdirSync(dir).sort();
  if (JSON.stringify(got) !== JSON.stringify(want)) fail(`Unexpected artifact contents: ${got.join(', ')} (want ${want.join(', ')}).`);
  for (const f of [archive, `${archive}.sha256`, tarball]) {
    const st = lstatSync(join(dir, f));
    if (!st.isFile()) fail(`${f} is not a regular file.`);
  }
  if (!lstatSync(join(dir, 'site')).isDirectory()) fail('site is not a directory.');
  // Every entry is checked too, as lib-publish does (.github#464).
  const pkg = readManifest(join(dir, tarball));
  if (pkg.name !== name || pkg.version !== version) fail(`Tarball holds ${pkg.name}@${pkg.version}, not ${name}@${version}.`);
  checkPublishFields(pkg);
  // Both registries: assets-publish-github-packages.yml verifies with this too,
  // and then allows GitHub Packages only. The npmjs job passes --registry, which wins.
  checkPublishConfig(pkg.publishConfig, tarball, ['https://registry.npmjs.org', REGISTRY]);
  // The workflows choose the dist-tag; npm would use this one and log another.
  if (pkg.publishConfig?.tag !== undefined) fail('package.json sets publishConfig.tag, which npm would use to publish: remove it.');
  const line = readFileSync(join(dir, `${archive}.sha256`), 'utf8').trim();
  if (line !== `${sha256(join(dir, archive))}  ${archive}`) fail(`${archive}.sha256 does not match ${archive}.`);
  return true;
}

/** Recursive byte-for-byte comparison of two directories. */
export function sameTree(a, b) {
  const list = (d) => readdirSync(d, { recursive: true }).map(String).sort();
  const la = list(a);
  if (JSON.stringify(la) !== JSON.stringify(list(b))) return false;
  return la.every((p) => {
    const [sa, sb] = [lstatSync(join(a, p)), lstatSync(join(b, p))];
    if (sa.isDirectory() || sb.isDirectory()) return sa.isDirectory() && sb.isDirectory();
    return sa.isFile() && sb.isFile() && readFileSync(join(a, p)).equals(readFileSync(join(b, p)));
  });
}

function refuseLinks(root) {
  for (const p of readdirSync(root, { recursive: true }).map(String)) {
    if (lstatSync(join(root, p)).isSymbolicLink()) fail(`${p} in the catalog is a symlink.`);
  }
}

/** Compare two X.Y.Z versions: negative, 0 or positive. */
export function compareVersions(a, b) {
  const pa = SEMVER.exec(a).slice(1).map(Number);
  const pb = SEMVER.exec(b).slice(1).map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/** The highest X.Y.Z directory under SITE/releases/, or '' when none. */
export function newestSnapshot(site) {
  const dir = join(site, 'releases');
  if (!existsSync(dir)) return '';
  return readdirSync(dir)
    .filter((v) => SEMVER.test(v) && lstatSync(join(dir, v)).isDirectory())
    .reduce((top, v) => (top === '' || compareVersions(v, top) > 0 ? v : top), '');
}

/**
 * Replace the latest catalog at SITE's root with DIST (keeping releases/,
 * and CNAME and .nojekyll unless DIST has its own) and add DIST as
 * releases/VERSION/. An existing
 * releases/VERSION/ is immutable: identical is a no-op, different fails.
 * When releases/ already holds a higher version (an older run re-run after a
 * newer release published, .github#188), only the snapshot is added: the
 * root keeps the newer catalog.
 */
export function syncPages({ site, dist, version }) {
  if (!SEMVER.test(version || '')) fail(`Version '${version}' is not X.Y.Z.`);
  if (!existsSync(join(site, '.git'))) fail(`${site} is not a git checkout.`);
  if (!existsSync(dist) || !lstatSync(dist).isDirectory()) fail(`${dist} is not a directory.`);
  refuseLinks(dist);
  for (const entry of readdirSync(dist)) {
    if (RESERVED_IN_DIST.has(entry)) fail(`The catalog must not contain a top-level '${entry}'.`);
  }
  const snapshot = join(site, 'releases', version);
  let snapshotState = 'added';
  if (existsSync(snapshot)) {
    if (!sameTree(snapshot, dist)) fail(`releases/${version}/ already exists with other contents; snapshots are immutable. Release a new version.`);
    snapshotState = 'unchanged';
  }
  const newest = newestSnapshot(site);
  const root = newest !== '' && compareVersions(newest, version) > 0 ? 'kept' : 'replaced';
  if (root === 'replaced') {
    for (const entry of readdirSync(site)) {
      if (!KEEP_AT_ROOT.has(entry)) rmSync(join(site, entry), { recursive: true, force: true });
    }
    cpSync(dist, site, { recursive: true });
  } else {
    console.log(`::notice::releases/${newest}/ is newer than ${version}: the site root keeps ${newest}; only releases/${version}/ is published.`);
  }
  if (snapshotState === 'added') cpSync(dist, snapshot, { recursive: true });
  if (!existsSync(join(site, '.nojekyll'))) writeFileSync(join(site, '.nojekyll'), '');
  return { snapshot: snapshotState, root };
}

function output(values) {
  for (const [k, v] of Object.entries(values)) {
    console.log(`${k}=${v}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
  }
}

function main([cmd, ...args]) {
  const env = process.env;
  if (cmd === 'plan') {
    output(
      plan({
        cwd: process.cwd(),
        packageDir: env.WORKING_DIRECTORY || '.',
        tag: env.TAG || '',
        dryRun: env.DRY_RUN === 'true',
        repository: env.GITHUB_REPOSITORY,
        defaultBranch: env.DEFAULT_BRANCH || 'main',
      }),
    );
  } else if (cmd === 'verify') {
    verify({ dir: env.ARTIFACT_DIR, name: env.NAME, version: env.VERSION, tarball: env.TARBALL, archive: env.ARCHIVE });
    console.log('Artifact verified.');
  } else if (cmd === 'sync-pages') {
    const [site, dist, version] = args;
    output(syncPages({ site, dist, version }));
  } else {
    fail(`Unknown command '${cmd}'. Use plan, verify or sync-pages.`);
  }
}

if (runDirectly(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    // Every error, not only PublishError, is one encoded line: Node's own
    // report would print the raw message and stack, which can hold a
    // caller's path (.github#261).
    console.error(`::error::${escapeData(errorText(err))}`);
    process.exit(1);
  }
}
