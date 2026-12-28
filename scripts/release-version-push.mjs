#!/usr/bin/env node
// Push job of release-version.yml (.github#110).
//
// The plan job runs semantic-release (npm code) with contents: read only and
// exports the release as a git bundle. This job holds id-token: write to mint
// the singleton-release App token, so it runs no npm code and no caller code:
// only git and this file (Node standard library).
//
//   verify  check the bundle against the caller checkout at SOURCE_SHA
//   push    verify, then push the release commit and tag atomically (a re-run
//           whose push already landed skips it)
//
// Env: BUNDLE, SOURCE_SHA, RELEASE_SHA, VERSION, TAG, TAG_PREFIX,
// WORKING_DIRECTORY, BUMP_PACKAGE_JSON, DEFAULT_BRANCH; push also reads
// GITHUB_REF.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorText, escapeData, printable } from './workflow-command.mjs';

const SHA = /^[0-9a-f]{40}$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const TAG_PREFIX_RE = /^(?:[a-z0-9][a-z0-9-]*-)?v$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const LOCK_FILES = ['package-lock.json', 'npm-shrinkwrap.json'];

/** No hooks or fsmonitor from the checkout's .git/config while a token is around. */
export function hardenedEnv(env = process.env) {
  const out = { ...env, HUSKY: '0' };
  let count = Number.parseInt(out.GIT_CONFIG_COUNT ?? '0', 10) || 0;
  for (const [key, value] of [
    ['core.hooksPath', '/dev/null'],
    ['core.fsmonitor', 'false'],
  ]) {
    out[`GIT_CONFIG_KEY_${count}`] = key;
    out[`GIT_CONFIG_VALUE_${count}`] = value;
    count += 1;
  }
  out.GIT_CONFIG_COUNT = String(count);
  return out;
}

export function makeGit(cwd, env = process.env) {
  const hardened = hardenedEnv(env);
  return (args, opts = {}) =>
    execFileSync('git', args, {
      cwd,
      env: hardened,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', opts.quiet ? 'ignore' : 'inherit'],
    }).trim();
}

export function readInputs(env) {
  const version = env.VERSION ?? '';
  if (!SEMVER.test(version)) throw new Error(`VERSION must be X.Y.Z (got '${version}').`);
  const tagPrefix = env.TAG_PREFIX || 'v';
  if (!TAG_PREFIX_RE.test(tagPrefix)) throw new Error(`Invalid TAG_PREFIX '${tagPrefix}'.`);
  const tag = env.TAG ?? '';
  if (tag !== `${tagPrefix}${version}`) throw new Error(`TAG '${tag}' does not match ${tagPrefix}${version}.`);
  const sourceSha = env.SOURCE_SHA ?? '';
  const releaseSha = env.RELEASE_SHA ?? '';
  if (!SHA.test(sourceSha)) throw new Error('SOURCE_SHA is not a full commit SHA.');
  if (!SHA.test(releaseSha)) throw new Error('RELEASE_SHA is not a full commit SHA.');
  const branch = env.DEFAULT_BRANCH || 'main';
  if (!BRANCH_RE.test(branch) || branch.includes('..')) throw new Error(`Invalid DEFAULT_BRANCH '${branch}'.`);
  const workingDirectory = env.WORKING_DIRECTORY || '.';
  if (path.isAbsolute(workingDirectory) || workingDirectory.split(/[\\/]/).includes('..')) {
    throw new Error(`WORKING_DIRECTORY '${workingDirectory}' must stay inside the repository.`);
  }
  if (!env.BUNDLE) throw new Error('BUNDLE is required.');
  return {
    version,
    tag,
    tagPrefix,
    sourceSha,
    releaseSha,
    branch,
    workingDirectory,
    bumpPackageJson: env.BUMP_PACKAGE_JSON !== 'false',
    bundle: path.resolve(env.BUNDLE),
  };
}

/**
 * working_directory as git prints paths under it: `packages//web`,
 * `packages/./web` and `./packages/web/` all give `packages/web`, and the
 * repository root gives `.` (.github#245). readInputs() and checkInputs()
 * already refuse absolute paths and `..`.
 */
export function normalizeWorkingDirectory(workingDirectory) {
  const wd = path.posix.normalize(workingDirectory || '.').replace(/\/+$/, '');
  return wd === '' || wd === '.' ? '.' : wd;
}

/** Repo-relative paths the release commit may touch. */
export function allowedFiles({ workingDirectory, bumpPackageJson }) {
  const dir = normalizeWorkingDirectory(workingDirectory);
  const wd = dir === '.' ? '' : `${dir}/`;
  const files = [`${wd}CHANGELOG.md`];
  if (bumpPackageJson) files.push(`${wd}package.json`, ...LOCK_FILES.map((f) => `${wd}${f}`));
  return files;
}

const parseJson = (text, label) => {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON.`);
  }
};

const withoutVersion = (pkg) => {
  const { version: _drop, ...rest } = pkg;
  return rest;
};

/** package.json may change its version field only, to VERSION. */
export function checkPackageJson(before, after, version, label = 'package.json') {
  const a = parseJson(before, `${label} before`);
  const b = parseJson(after, `${label} after`);
  if (b.version !== version) throw new Error(`${label}: version is '${b.version}', expected '${version}'.`);
  if (JSON.stringify(withoutVersion(a)) !== JSON.stringify(withoutVersion(b))) {
    throw new Error(`${label}: the release commit changes more than the version field.`);
  }
}

/** A lockfile may change its top-level version and packages[""].version only. */
export function checkLockfile(before, after, version, label) {
  const strip = (lock) => {
    const copy = structuredClone(lock);
    delete copy.version;
    if (copy.packages && copy.packages[''] && typeof copy.packages[''] === 'object') delete copy.packages[''].version;
    return copy;
  };
  const a = parseJson(before, `${label} before`);
  const b = parseJson(after, `${label} after`);
  if (b.version !== undefined && b.version !== version) {
    throw new Error(`${label}: version is '${b.version}', expected '${version}'.`);
  }
  if (JSON.stringify(strip(a)) !== JSON.stringify(strip(b))) {
    throw new Error(`${label}: the release commit changes more than the version fields.`);
  }
}

/**
 * Committer of every release commit: release-version.yml's plan job sets
 * GIT_COMMITTER_EMAIL to this before semantic-release commits, and the push
 * job pushes that commit unchanged. The plan's source_sha gate (run.mjs)
 * counts only commits with this committer (.github#217).
 */
export const RELEASE_COMMITTER_EMAIL = 'singleton-release[bot]@users.noreply.github.com';

/**
 * Parse `git diff-tree -z --no-renames --name-status` output: NUL-separated
 * status and path fields, so a path with `"`, `\`, a tab, a newline or other
 * control characters arrives as is, never quoted (.github#232). Anything
 * else throws, so callers fail closed.
 */
export function parseNameStatusZ(out) {
  const fields = out.split('\0');
  if (fields.at(-1) === '') fields.pop();
  if (fields.length % 2 !== 0) throw new Error('Unexpected git diff-tree output: an odd number of fields.');
  const changes = [];
  for (let i = 0; i < fields.length; i += 2) {
    const [status, file] = [fields[i], fields[i + 1]];
    if (!/^[ACDMTUX]$/.test(status) || !file) throw new Error(`Unexpected git diff-tree entry '${printable(status)}'.`);
    changes.push({ status, file });
  }
  return changes;
}

const RELEASE_REF = 'refs/release-version/branch';
const RELEASE_TAG_REF = 'refs/release-version/tag';

export function verify(inputs, git) {
  const { bundle, branch, tag, sourceSha, releaseSha, version } = inputs;
  const head = git(['rev-parse', 'HEAD']);
  if (head !== sourceSha) throw new Error(`Checked out ${head}, expected SOURCE_SHA ${sourceSha}.`);
  git(['bundle', 'verify', '--quiet', bundle], { quiet: true });
  const heads = git(['bundle', 'list-heads', bundle])
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' ')[1])
    .sort();
  const expected = [`refs/heads/${branch}`, `refs/tags/${tag}`].sort();
  if (JSON.stringify(heads) !== JSON.stringify(expected)) {
    throw new Error(`The bundle must hold exactly ${expected.join(' and ')} (has ${heads.join(', ') || 'nothing'}).`);
  }
  git(
    [
      'fetch',
      '--quiet',
      '--no-tags',
      '--force',
      bundle,
      `refs/heads/${branch}:${RELEASE_REF}`,
      `refs/tags/${tag}:${RELEASE_TAG_REF}`,
    ],
    { quiet: true },
  );
  const bundled = git(['rev-parse', RELEASE_REF]);
  if (bundled !== releaseSha) throw new Error(`The bundle's ${branch} is ${bundled}, expected RELEASE_SHA ${releaseSha}.`);
  if (git(['cat-file', '-t', RELEASE_TAG_REF]) !== 'commit') {
    throw new Error(`Tag ${tag} must be a lightweight tag on the release commit.`);
  }
  if (git(['rev-parse', RELEASE_TAG_REF]) !== releaseSha) throw new Error(`Tag ${tag} is not on RELEASE_SHA.`);
  const parents = git(['rev-list', '--parents', '-n', '1', releaseSha]).split(' ').slice(1);
  if (parents.length !== 1 || parents[0] !== sourceSha) {
    throw new Error(`The release commit must have SOURCE_SHA ${sourceSha} as its only parent.`);
  }
  const subject = git(['log', '-1', '--format=%B', releaseSha]).trim();
  const expectedSubject = `chore(release): ${tag} [skip ci]`;
  if (subject !== expectedSubject) throw new Error(`Release commit message is '${subject}', expected '${expectedSubject}'.`);

  const allowed = new Set(allowedFiles(inputs));
  // NUL-separated paths, as run.mjs isReleaseCommit reads them (.github#232).
  const changes = parseNameStatusZ(
    git(['diff-tree', '-z', '--no-commit-id', '--no-renames', '-r', '--name-status', sourceSha, releaseSha]),
  );
  if (changes.length === 0) throw new Error('The release commit changes nothing.');
  for (const { status, file } of changes) {
    if (!allowed.has(file)) throw new Error(
        `The release commit touches ${printable(file)}; only ${[...allowed].map(printable).join(', ')} may change.`,
      );
    if (status === 'D') throw new Error(`The release commit deletes ${printable(file)}.`);
  }
  for (const { status, file } of changes) {
    const base = path.posix.basename(file);
    if (base === 'CHANGELOG.md') continue;
    if (status !== 'M') throw new Error(`${printable(file)} must already exist before the release commit.`);
    const before = git(['show', `${sourceSha}:${file}`]);
    const after = git(['show', `${releaseSha}:${file}`]);
    if (base === 'package.json') checkPackageJson(before, after, version, printable(file));
    else checkLockfile(before, after, version, printable(file));
  }
  console.log(`Verified ${tag}: ${releaseSha} on top of ${sourceSha}, touching ${changes.map((c) => printable(c.file)).join(', ')}.`);
}

/** Where the remote tag and branch stand: lets a re-run skip a push that already landed. */
export function remoteState(inputs, git) {
  const out = git(['ls-remote', 'origin', `refs/heads/${inputs.branch}`, `refs/tags/${inputs.tag}`]);
  const refs = Object.fromEntries(
    out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [sha, ref] = line.split('\t');
        return [ref, sha];
      }),
  );
  return { branch: refs[`refs/heads/${inputs.branch}`] ?? '', tag: refs[`refs/tags/${inputs.tag}`] ?? '' };
}

export function push(inputs, git, env = process.env) {
  if (env.GITHUB_REF !== `refs/heads/${inputs.branch}`) {
    throw new Error(`Releases are pushed from ${inputs.branch} only (ref is ${env.GITHUB_REF}).`);
  }
  verify(inputs, git);
  const remote = remoteState(inputs, git);
  if (remote.tag) {
    if (remote.tag !== inputs.releaseSha) {
      throw new Error(`Tag ${inputs.tag} already exists on origin at ${remote.tag}. Refusing to move it.`);
    }
    console.log(`${inputs.tag} is already on origin at ${inputs.releaseSha}: nothing to push.`);
    return { pushed: false };
  }
  if (remote.branch !== inputs.sourceSha) {
    throw new Error(
      `${inputs.branch} moved to ${remote.branch} since the plan (${inputs.sourceSha}). Nothing pushed; the next run releases the newer commits.`,
    );
  }
  git(['tag', inputs.tag, inputs.releaseSha]);
  git([
    'push',
    '--atomic',
    '--no-verify',
    'origin',
    `${inputs.releaseSha}:refs/heads/${inputs.branch}`,
    `refs/tags/${inputs.tag}:refs/tags/${inputs.tag}`,
  ]);
  console.log(`Pushed ${inputs.tag} and ${inputs.branch} at ${inputs.releaseSha}.`);
  return { pushed: true };
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const command = argv[0];
  const inputs = readInputs(env);
  const git = makeGit(process.cwd(), env);
  if (command === 'verify') return verify(inputs, git);
  if (command === 'push') {
    const { pushed } = push(inputs, git, env);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `pushed=${pushed}\n`);
    return;
  }
  throw new Error(`Unknown command '${command ?? ''}'. Use verify or push.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    main();
  } catch (error) {
    console.error(`::error::${escapeData(errorText(error))}`);
    process.exit(1);
  }
}
