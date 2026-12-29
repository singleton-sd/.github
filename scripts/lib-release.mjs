#!/usr/bin/env node
/**
 * Release planner for lib-publish.yml (FR-LIB-01..05). Commit types are
 * classified by semantic-release's commit-analyzer (release/semantic/classify.mjs,
 * .github#101) and passed in as DERIVED_INCREMENT; this file keeps the shared
 * version, tags, retries, the record and the atomic annotated-tag push.
 *
 * Moved from config-kit scripts/release.mjs (LIB-01) with three changes:
 * - several packages share one version and one annotated tag vX.Y.Z (D-ST-2);
 * - a major is never automatic: feat!/BREAKING CHANGE fails the plan unless the
 *   caller ran workflow_dispatch with major: true (rules/ci.md);
 * - force_release turns "nothing to release" into a patch (DBT-11).
 *
 * Commands (inputs come from env, never argv, so workflow inputs are not
 * interpolated into run:):
 *   plan     read tags, commits and the registry; write the plan to GITHUB_OUTPUT
 *   apply    write VERSION into every package.json (local only, no commit)
 *   tag      write VERSION, commit, tag and atomically push (App token job)
 *   record   create the tag's GitHub Release with the lib-publish.json
 *            recovery record (record job, GITHUB_TOKEN contents: write; #41, #58)
 *
 * The record (#41, engineering#139 B) lists each package's name, folder and
 * tarball integrity. A version already on the registry is checked against
 * it (or, without a record, against the freshly packed tarball): equal is
 * published, different fails. resume_tag republishes from a record.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { runDirectly } from './run-directly.mjs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { errorText, escapeData, printable } from './workflow-command.mjs';

export const DEFAULT_REGISTRY = 'https://npm.pkg.github.com';
const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;
const PACKAGE_DIR_RE = /^[A-Za-z0-9._@+/-]+$/;
const INTEGRITY_RE = /^sha512-[A-Za-z0-9+/]{86}==$/;
const SHA_RE = /^[0-9a-f]{40}$/;
export const RECORD_ASSET = 'lib-publish.json';

/** @typedef {'major' | 'minor' | 'patch'} Increment */

export function run(file, args, options = {}) {
  return execFileSync(file, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  }).trim();
}

export const runGit = (args, options) => run('git', args, options);

export function isReleaseCommitMessage(message) {
  const subject = (typeof message === 'string' ? message : '').split('\n')[0] ?? '';
  return /^chore\(release\)/i.test(subject);
}

export const formatReleaseCommitMessage = (version) => `chore(release): v${version}`;

export function assertMainRef(ref) {
  if (ref !== 'refs/heads/main') {
    throw new Error(`Release is only allowed from main (ref is ${ref || '(empty)'}).`);
  }
}

export function parseVersion(input) {
  const match = String(input ?? '')
    .trim()
    .match(VERSION_RE);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : null;
}

const TAG_PREFIX_RE = /^(?:[a-z0-9][a-z0-9-]*-)?v$/;

/** Callers keep 'v'. self-test uses a fixture prefix: this repo has its own v1.x.y tags. */
export function checkTagPrefix(prefix) {
  if (!TAG_PREFIX_RE.test(prefix)) throw new Error(`Invalid tag_prefix '${prefix}': use 'v' or '<name>-v'.`);
  return prefix;
}

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function tagNameFor(version, prefix = 'v') {
  const parsed = parseVersion(version);
  if (!parsed) throw new Error(`Invalid stable version: ${version}`);
  return `${checkTagPrefix(prefix)}${parsed}`;
}

export function compareVersions(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

export function versionsFromTags(tags, prefix = 'v') {
  const re = new RegExp(`^${escapeRe(checkTagPrefix(prefix))}(\\d+\\.\\d+\\.\\d+)$`);
  return tags
    .map((tag) => re.exec(tag)?.[1] ?? null)
    .filter((version) => typeof version === 'string')
    .sort(compareVersions);
}

export function bumpVersion(version, increment) {
  const parsed = parseVersion(version);
  if (!parsed) throw new Error(`Invalid version: ${version}`);
  const [major, minor, patch] = parsed.split('.').map(Number);
  if (increment === 'major') return `${major + 1}.0.0`;
  if (increment === 'minor') return `${major}.${minor + 1}.0`;
  if (increment === 'patch') return `${major}.${minor}.${patch + 1}`;
  throw new Error(`Unknown increment: ${increment}`);
}

export function nextFreeVersion(baseVersion, increment, tags, prefix = 'v') {
  const existing = new Set(versionsFromTags(tags, prefix));
  let base = parseVersion(baseVersion) ?? '0.0.0';
  for (let i = 0; i < 50; i += 1) {
    const next = bumpVersion(base, increment);
    if (!existing.has(next)) return next;
    base = next;
  }
  throw new Error(`Could not find a free version after ${base}`);
}

export function resolveIncrement({ derived, major, eventName, forceRelease }) {
  if (major) {
    if (eventName !== 'workflow_dispatch') {
      throw new Error('major: true is only accepted on workflow_dispatch (rules/ci.md).');
    }
    return 'major';
  }
  if (derived === 'breaking') {
    throw new Error(
      'A breaking change (feat! or BREAKING CHANGE) needs a major release. Majors are never ' +
        'automatic: after a Pato-approved ticket, run the caller with workflow_dispatch and major: true.',
    );
  }
  if (derived) return derived;
  return forceRelease ? 'patch' : null;
}

/** All packages must start at the same version (D-ST-2). */
export function sharedVersion(packages) {
  if (packages.length === 0) throw new Error('No packages listed.');
  const versions = new Set(packages.map((pkg) => pkg.version));
  if (versions.size !== 1) {
    const list = packages.map((pkg) => `${pkg.name}@${pkg.version}`).join(', ');
    throw new Error(`All packages must share one version before a release: ${list}`);
  }
  const version = parseVersion(packages[0].version);
  if (!version) throw new Error(`Invalid package.json version: ${packages[0].version}`);
  return version;
}

/**
 * @param {object} args
 * @param {{name: string, version: string}[]} args.packages  package.json name/version at HEAD
 * @param {string[]} args.tags
 * @param {'major'|'minor'|'patch'|'breaking'|null} args.derived  commit classification since the latest
 *   tag (semantic-release commit-analyzer, release/semantic/classify.mjs); 'breaking' for a major
 * @param {string} args.headMessage
 * @param {(name: string, version: string) => boolean} args.isPublished
 * @param {(tag: string) => string | null} args.tagCommit
 * @param {string} args.headSha
 */
export function planRelease({
  packages,
  tags,
  derived = null,
  headMessage,
  isPublished,
  tagCommit,
  headSha,
  major = false,
  eventName = 'push',
  forceRelease = false,
  tagPrefix = 'v',
  existedAtTag = () => true,
}) {
  const current = sharedVersion(packages);
  const names = packages.map((pkg) => pkg.name);
  const missingAt = (version) => names.filter((name) => !isPublished(name, version));
  // A package added after the tag was never released at that version: it is
  // not a partial publish, it joins the next version.
  const missingFromTag = (version) =>
    packages
      .filter((pkg) => existedAtTag(tagNameFor(version, tagPrefix), pkg))
      .map((pkg) => pkg.name)
      .filter((name) => !isPublished(name, version));
  const retryFrom = (version, retry) => {
    const tag = tagNameFor(version, tagPrefix);
    const tagSha = tagCommit(tag);
    const sourceSha = tagSha ?? headSha;
    return {
      kind: 'release',
      version,
      tag,
      sourceSha,
      needsBumpCommit: false,
      needsTag: !tagSha,
      publish: missingAt(version),
      members: names,
      retry,
    };
  };

  const latest = versionsFromTags(tags, tagPrefix).at(-1) ?? null;
  // A dispatch that asks for a release (major or force_release) must either
  // get one or be reported as not handled; a retry never satisfies it.
  const dispatchRequest = eventName === 'workflow_dispatch' && (major || forceRelease);

  // The bump commit itself landed on main: finish anything left, never
  // re-bump. Only when its version is not ahead of the latest tag: the tag
  // job pushes the bump and its tag atomically, so a release-like subject
  // with a version past every tag is an ordinary commit, not a release.
  if (isReleaseCommitMessage(headMessage) && (!latest || compareVersions(current, latest) <= 0)) {
    const retry = retryFrom(current, true);
    const nothingLeft = retry.publish.length === 0 && !retry.needsTag;
    if (!(dispatchRequest && nothingLeft)) {
      return dispatchRequest ? { ...retry, pendingRequest: true } : retry;
    }
  } else if (!latest) {
    return { ...retryFrom(current, false), first: true };
  }

  if (compareVersions(current, latest) > 0) {
    throw new Error(
      `package.json is at ${current}, ahead of the latest tag ${tagNameFor(latest, tagPrefix)}. ` +
        'Versions come from tags: put package.json back to the tagged version, or tag it first.',
    );
  }

  // A re-run after a partial publish: finish the latest tag first (FR-LIB-05).
  if (missingFromTag(latest).length > 0) {
    const retry = retryFrom(latest, true);
    const atTag = packages.filter((pkg) => existedAtTag(tagNameFor(latest, tagPrefix), pkg)).map((pkg) => pkg.name);
    return {
      ...retry,
      publish: retry.publish.filter((name) => missingFromTag(latest).includes(name)),
      members: atTag,
      ...(dispatchRequest ? { pendingRequest: true } : {}),
    };
  }

  const increment = resolveIncrement({
    derived,
    major,
    eventName,
    forceRelease,
  });
  if (!increment) return { kind: 'empty' };
  const next = nextFreeVersion(latest, increment, tags, tagPrefix);
  return {
    kind: 'release',
    version: next,
    tag: tagNameFor(next, tagPrefix),
    sourceSha: headSha,
    needsBumpCommit: next !== current,
    needsTag: true,
    publish: names,
    members: names,
    increment,
  };
}

/**
 * Decide, per member of the release, what the publish job does (#41 part 2).
 * registryIntegrity(name, version) is the registry's dist.integrity, or null
 * when that version is not there. A record entry is the integrity this
 * release packed; without one the plan packs the package and compares.
 * @returns {{publish: string[], verify: Record<string, string>, skipped: string[]}}
 */
export function resolvePublishSet({ members, version, registryIntegrity, record = null }) {
  const publish = [];
  const verify = {};
  const skipped = [];
  for (const name of members) {
    const existing = registryIntegrity(name, version);
    if (!existing) {
      publish.push(name);
      continue;
    }
    const entry = record?.packages.find((pkg) => pkg.name === name);
    if (!entry) {
      verify[name] = existing;
      continue;
    }
    if (entry.integrity !== existing) {
      throw new Error(
        `${name}@${version} on the registry (${existing}) is not the tarball ${record.tag} recorded ` +
          `(${entry.integrity}). Something else published this version: release a new version instead.`,
      );
    }
    skipped.push(name);
  }
  return { publish, verify, skipped };
}

/** Parse and check a lib-publish.json recovery record for one tag. */
export function parseRecord(text, { tag, tagPrefix = 'v' }) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${RECORD_ASSET} for ${tag} is not JSON.`);
  }
  const fail = (why) => {
    throw new Error(`${RECORD_ASSET} for ${tag}: ${why}`);
  };
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail('not an object.');
  if (data.schema !== 1) fail(`schema must be 1, not ${JSON.stringify(data.schema)}.`);
  if (data.tag !== tag) fail(`tag is ${JSON.stringify(data.tag)}.`);
  if (typeof data.version !== 'string' || tagNameFor(data.version, tagPrefix) !== tag) fail('version does not match the tag.');
  if (typeof data.release_sha !== 'string' || !SHA_RE.test(data.release_sha)) fail('release_sha is not a commit SHA.');
  if (typeof data.working_directory !== 'string' || data.working_directory === '') fail('working_directory is missing.');
  if (!Array.isArray(data.packages) || data.packages.length === 0) fail('packages is empty.');
  const dirs = parsePackageDirs(data.packages.map((pkg) => pkg?.dir).join('\n'));
  const packages = data.packages.map((pkg, i) => {
    if (typeof pkg.name !== 'string' || !/^@singleton-sd\/[a-z0-9][a-z0-9._-]*$/.test(pkg.name)) {
      fail(`package ${i} name ${JSON.stringify(pkg.name)} is not an @singleton-sd/ package.`);
    }
    if (typeof pkg.integrity !== 'string' || !INTEGRITY_RE.test(pkg.integrity)) {
      fail(`${pkg.name} integrity is not sha512.`);
    }
    return { name: pkg.name, dir: dirs[i], integrity: pkg.integrity };
  });
  if (new Set(packages.map((pkg) => pkg.name)).size !== packages.length) fail('a package is listed twice.');
  return {
    tag,
    version: data.version,
    releaseSha: data.release_sha,
    workingDirectory: data.working_directory,
    packages,
  };
}

export function formatRecord({ tag, version, releaseSha, workingDirectory, packages }) {
  return `${JSON.stringify(
    {
      schema: 1,
      tag,
      version,
      release_sha: releaseSha,
      working_directory: workingDirectory,
      packages: packages.map(({ name, dir, integrity }) => ({ name, dir, integrity })),
    },
    null,
    2,
  )}\n`;
}

/**
 * resume_tag: finish exactly the release a record describes, from its
 * commit, whatever the current package list says (#41 part 1).
 */
export function planResume({ record, packages, tagSha, registryIntegrity }) {
  if (tagSha !== record.releaseSha) {
    throw new Error(`Tag ${record.tag} points at ${tagSha ?? 'nothing'}, but its record says ${record.releaseSha}.`);
  }
  for (const entry of record.packages) {
    const pkg = packages.find((candidate) => candidate.dir === entry.dir);
    if (!pkg || pkg.name !== entry.name) {
      throw new Error(`${entry.dir}/package.json at ${record.tag} is not ${entry.name}.`);
    }
    if (parseVersion(pkg.version) !== record.version) {
      throw new Error(`${entry.name} is at ${pkg.version} in ${record.tag}, expected ${record.version}.`);
    }
  }
  const set = resolvePublishSet({
    members: record.packages.map((pkg) => pkg.name),
    version: record.version,
    registryIntegrity,
    record,
  });
  return {
    kind: 'release',
    version: record.version,
    tag: record.tag,
    sourceSha: record.releaseSha,
    needsBumpCommit: false,
    needsTag: false,
    publish: set.publish,
    members: record.packages.map((pkg) => pkg.name),
    retry: true,
    resume: true,
    set,
  };
}

export function atomicPushArgs(refs, prefix = 'v') {
  if (refs.length === 0) throw new Error('No refs to push');
  const tagRef = new RegExp(`^refs/tags/${escapeRe(checkTagPrefix(prefix))}\\d+\\.\\d+\\.\\d+$`);
  for (const ref of refs) {
    if (ref !== 'HEAD:main' && !tagRef.test(ref)) {
      throw new Error(`Refusing to push unexpected ref: ${ref}`);
    }
  }
  return ['push', '--atomic', 'origin', ...refs];
}

/** Package folders: one per line or comma separated, relative to the working directory. */
export function parsePackageDirs(raw) {
  const dirs = String(raw ?? '')
    .split(/[\n,]/)
    .map((dir) => dir.trim())
    .filter(Boolean);
  if (dirs.length === 0) throw new Error('packages is empty.');
  for (const dir of dirs) {
    if (!PACKAGE_DIR_RE.test(dir) || dir.startsWith('/') || dir.split('/').includes('..')) {
      throw new Error(`Invalid package folder '${dir}': use a relative path without '..'.`);
    }
  }
  if (new Set(dirs).size !== dirs.length) throw new Error('packages lists a folder twice.');
  return dirs;
}

export function readPackages(root, dirs) {
  const base = realpathSync(root);
  const packages = dirs.map((dir) => {
    const file = path.join(root, dir, 'package.json');
    // No symlink in a package path: one could lead tag's version write out
    // of the working directory, and git won't stage a path through one, so
    // a bump commit would fail or leave the version out (.github#368).
    if (realpathSync(file) !== path.join(base, dir, 'package.json')) {
      throw Object.assign(new Error(`${dir}/package.json goes through a symlink: list the real folder in packages.`), { symlinkDir: dir });
    }
    const pkg = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof pkg.name !== 'string' || !pkg.name.startsWith('@singleton-sd/')) {
      throw new Error(`${dir}/package.json: name must be an @singleton-sd/ package.`);
    }
    if (pkg.private === true) throw new Error(`${dir}/package.json: private packages cannot be published.`);
    if (typeof pkg.version !== 'string') throw new Error(`${dir}/package.json: version is missing.`);
    return { dir, file, name: pkg.name, version: pkg.version };
  });
  if (new Set(packages.map((pkg) => pkg.name)).size !== packages.length) {
    throw new Error('Two package folders have the same package name.');
  }
  return packages;
}

/** readPackages for a resume: the folders come from the release record. */
export function readRecordPackages(root, record, tag) {
  try {
    return readPackages(root, record.packages.map((pkg) => pkg.dir));
  } catch (error) {
    // The packages input can't fix a recorded folder (.github#368).
    if (error.symlinkDir === undefined) throw error;
    throw new Error(`${tag}'s ${RECORD_ASSET} lists ${error.symlinkDir}, which goes through a symlink. Publish it by hand from the tag.`);
  }
}

export function writeVersions(packages, version) {
  for (const pkg of packages) {
    const data = JSON.parse(readFileSync(pkg.file, 'utf8'));
    if (data.version === version) continue;
    data.version = version;
    writeFileSync(pkg.file, `${JSON.stringify(data, null, 2)}\n`);
  }
}

function npmErrorText(error) {
  if (!error || typeof error !== 'object') return String(error);
  return ['message', 'stderr', 'stdout']
    .map((key) => (typeof error[key] === 'string' ? error[key] : ''))
    .join('\n');
}

export function isNpmNotFoundError(error) {
  return /\bE404\b/.test(npmErrorText(error));
}

export function packageIsPublished(name, version, registry = DEFAULT_REGISTRY, exec = run) {
  try {
    return exec('npm', ['view', `${name}@${version}`, 'version', '--registry', registry]) === version;
  } catch (error) {
    if (isNpmNotFoundError(error)) return false;
    throw error;
  }
}

/** dist.integrity of name@version, or null when that version is not there. */
export function registryIntegrity(name, version, registry = DEFAULT_REGISTRY, exec = run) {
  let out;
  try {
    out = exec('npm', ['view', `${name}@${version}`, 'dist.integrity', '--registry', registry]);
  } catch (error) {
    if (isNpmNotFoundError(error)) return null;
    throw error;
  }
  if (out === '') return null; // the package exists, this version does not
  if (!INTEGRITY_RE.test(out)) throw new Error(`${name}@${version}: unexpected dist.integrity ${JSON.stringify(out)}.`);
  return out;
}

/**
 * The lib-publish.json text attached to the tag's GitHub Release, or null
 * when there is no release or no such asset. gh reads GH_TOKEN.
 */
export function fetchRecordText(repo, tag, exec = run) {
  let release;
  try {
    release = JSON.parse(exec('gh', ['api', `repos/${repo}/releases/tags/${encodeURIComponent(tag)}`]));
  } catch (error) {
    if (/HTTP 404|Not Found/.test(npmErrorText(error))) return null;
    throw error;
  }
  const asset = (release.assets ?? []).find((item) => item.name === RECORD_ASSET);
  if (!asset) return null;
  if (!Number.isInteger(asset.id)) throw new Error(`Release ${tag}: asset id is invalid.`);
  return exec('gh', ['api', '-H', 'Accept: application/octet-stream', `repos/${repo}/releases/assets/${asset.id}`]);
}

function tagCommitFor(git) {
  return (tag) => {
    try {
      return git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`]);
    } catch {
      return null;
    }
  };
}

function setOutput(name, value) {
  if (!process.env.GITHUB_OUTPUT) return;
  const text = String(value);
  if (text.includes('\n')) {
    const delimiter = `EOF_${randomBytes(8).toString('hex')}`;
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}<<${delimiter}\n${text}\n${delimiter}\n`);
  } else {
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${text}\n`);
  }
}

const truthy = (value) => value === 'true';

/**
 * The classify step (release/semantic/classify.mjs, semantic-release's
 * commit-analyzer) runs before plan and passes patch, minor, breaking or none.
 */
export function parseDerived(value) {
  if (value === undefined || value === '') {
    throw new Error('DERIVED_INCREMENT is missing: the classify step (semantic-release commit-analyzer) must run before plan.');
  }
  if (value === 'none') return null;
  if (['patch', 'minor', 'breaking'].includes(value)) return value;
  throw new Error(`DERIVED_INCREMENT must be patch, minor, breaking or none (got '${value}').`);
}

function commandPlan(env) {
  const dryRun = truthy(env.DRY_RUN);
  if (!dryRun) assertMainRef(env.GITHUB_REF);
  const root = process.cwd();
  const registry = env.REGISTRY || DEFAULT_REGISTRY;
  const tagPrefix = checkTagPrefix(env.TAG_PREFIX || 'v');
  const lookupIntegrity = (name, version) => {
    try {
      return registryIntegrity(name, version, registry);
    } catch (error) {
      // dry_run must not need registry access (self-test, pull requests).
      if (!dryRun) throw error;
      console.log(`::warning::dry_run: could not look up ${escapeData(`${name}@${version}`)}; treating it as unpublished.`);
      return null;
    }
  };
  const lookupRecord = (tag) => {
    let text;
    try {
      text = fetchRecordText(env.GITHUB_REPOSITORY, tag);
    } catch (error) {
      if (!dryRun) throw error;
      console.log(`::warning::dry_run: could not read the ${tag} release; treating it as having no record.`);
      return null;
    }
    return text === null ? null : parseRecord(text, { tag, tagPrefix });
  };

  const resumeTag = env.RESUME_TAG || '';
  if (resumeTag) {
    if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch') throw new Error('resume_tag is only accepted on workflow_dispatch.');
    if (truthy(env.MAJOR) || truthy(env.FORCE_RELEASE)) throw new Error('resume_tag cannot be combined with major or force_release.');
    if (!versionsFromTags([resumeTag], tagPrefix).length) throw new Error(`resume_tag '${resumeTag}' is not a ${tagPrefix}X.Y.Z tag.`);
    const record = lookupRecord(resumeTag);
    if (!record) {
      throw new Error(`Release ${resumeTag} has no ${RECORD_ASSET}: it predates recovery records. Publish it by hand from the tag.`);
    }
    if (record.workingDirectory !== (env.WORKING_DIRECTORY || '.')) {
      throw new Error(`${resumeTag} was released from working_directory '${record.workingDirectory}', not '${env.WORKING_DIRECTORY || '.'}'.`);
    }
    const tagSha = tagCommitFor(runGit)(resumeTag);
    // Plan from the release commit: the record's folders, not today's list.
    runGit(['checkout', '--quiet', '--detach', record.releaseSha]);
    const packages = readRecordPackages(root, record, resumeTag);
    const plan = planResume({ record, packages, tagSha, registryIntegrity: lookupIntegrity });
    return writePlan(plan, packages, plan.set, dryRun);
  }

  const packages = readPackages(root, parsePackageDirs(env.PACKAGES));
  const tagList = runGit(['tag', '--list', `${tagPrefix}*`]);
  const tags = tagList ? tagList.split('\n').filter(Boolean) : [];
  const plan = planRelease({
    packages,
    tags,
    derived: parseDerived(env.DERIVED_INCREMENT),
    headMessage: runGit(['log', '-1', '--format=%B']),
    headSha: runGit(['rev-parse', 'HEAD']),
    isPublished: (name, version) => lookupIntegrity(name, version) !== null,
    tagCommit: tagCommitFor(runGit),
    major: truthy(env.MAJOR),
    eventName: env.GITHUB_EVENT_NAME,
    forceRelease: truthy(env.FORCE_RELEASE),
    tagPrefix,
    existedAtTag: (tag, pkg) => {
      try {
        const file = path.posix.join(pkg.dir, 'package.json');
        return JSON.parse(runGit(['show', `refs/tags/${tag}:./${file}`])).name === pkg.name;
      } catch {
        return false;
      }
    },
  });
  if (plan.kind === 'empty') {
    console.log('Nothing to release.');
    setOutput('kind', 'empty');
    setOutput('publish_count', '0');
    return;
  }
  const set = resolvePublishSet({
    members: plan.members,
    version: plan.version,
    registryIntegrity: lookupIntegrity,
    record: plan.needsTag ? null : lookupRecord(plan.tag),
  });
  return writePlan(plan, packages, set, dryRun);
}

function writePlan(plan, packages, set, dryRun) {
  // Packages already on the registry without a record are packed too, so the
  // plan job can compare them before anything is tagged (#41 part 2).
  const toPack = [...set.publish, ...Object.keys(set.verify)];
  const selected = packages.filter((pkg) => toPack.includes(pkg.name));
  const dirs = selected.map((pkg) => pkg.dir);
  // Package names come from the caller's package.json: printable, so a
  // newline in one cannot start a workflow command (.github#246).
  for (const name of set.skipped) console.log(printable(`Package ${name}@${plan.version} is on the registry as recorded: skipped.`));
  for (const name of Object.keys(set.verify)) {
    console.log(printable(`Package ${name}@${plan.version} is already on the registry with no record: packing it to compare.`));
  }
  console.log(
    printable(
      `${dryRun ? 'Dry-run' : 'Planned'} ${plan.tag} for ${packages.map((p) => p.name).join(', ')}` +
        `${plan.first ? ' [first release]' : ''}${plan.retry ? ' [retry]' : ''}; ` +
        `to publish: ${plan.publish.join(', ') || 'none'}`,
    ),
  );
  if (plan.pendingRequest) {
    console.log(
      `::warning::This run finishes ${plan.tag} only. The major/force_release request was not handled: dispatch again once this run is green.`,
    );
  }
  setOutput('kind', 'release');
  setOutput('version', plan.version);
  setOutput('tag', plan.tag);
  setOutput('source_sha', plan.sourceSha);
  setOutput('needs_bump_commit', plan.needsBumpCommit ? 'true' : 'false');
  setOutput('needs_tag', plan.needsTag ? 'true' : 'false');
  setOutput('publish_dirs', dirs.join('\n'));
  setOutput('publish_names', selected.map((pkg) => pkg.name).join(','));
  setOutput('publish_count', String(dirs.length));
  setOutput('verify', JSON.stringify(set.verify));
  // Folder per member, for the record the tag job writes.
  setOutput(
    'members',
    JSON.stringify(packages.filter((pkg) => plan.members.includes(pkg.name)).map(({ name, dir }) => ({ name, dir }))),
  );
}

/**
 * Plan job, after pack: fail when a version already on the registry is not
 * the tarball just packed; print the record's packages (name, dir,
 * integrity) for the tag job. CHECKED is lib-publish-verify.mjs output.
 */
export function checkPacked({ checked, verify, members }) {
  const integrityOf = new Map();
  for (const line of checked.split('\n').filter(Boolean)) {
    const [, spec, integrity] = line.split('\t');
    integrityOf.set(spec.slice(0, spec.lastIndexOf('@')), integrity);
  }
  for (const [name, existing] of Object.entries(verify)) {
    const packed = integrityOf.get(name);
    if (packed !== existing) {
      throw new Error(
        `${name} is already on the registry at this version with different contents (${existing}, packed ` +
          `${packed ?? 'nothing'}). It was published outside this release: release a new version instead.`,
      );
    }
  }
  return members
    .filter((member) => integrityOf.has(member.name))
    .map((member) => ({ ...member, integrity: integrityOf.get(member.name) }));
}

function commandCheckPacked(env) {
  const packages = checkPacked({
    checked: readFileSync(env.CHECKED, 'utf8'),
    verify: JSON.parse(env.VERIFY || '{}'),
    members: JSON.parse(env.MEMBERS || '[]'),
  });
  setOutput('record_packages', JSON.stringify(packages));
}

/**
 * Record job: create the tag's GitHub Release with lib-publish.json, or leave
 * an existing record alone when it matches. gh reads GH_TOKEN (the record
 * job's GITHUB_TOKEN, contents: write; #58).
 */
export function recordRelease(env, exec = run) {
  assertMainRef(env.GITHUB_REF);
  const version = requireVersion(env);
  const tagPrefix = checkTagPrefix(env.TAG_PREFIX || 'v');
  const tag = tagNameFor(version, tagPrefix);
  if (env.TAG !== tag) throw new Error(`TAG ${env.TAG} does not match VERSION ${version}.`);
  if (!SHA_RE.test(env.RELEASE_SHA ?? '')) throw new Error('RELEASE_SHA is invalid.');
  const members = JSON.parse(env.MEMBERS || '[]');
  const packages = JSON.parse(env.RECORD_PACKAGES || '[]');
  const missing = members.filter((member) => !packages.some((pkg) => pkg.name === member.name));
  if (missing.length > 0) {
    throw new Error(`No packed integrity for ${missing.map((m) => m.name).join(', ')}: cannot write the record.`);
  }
  const text = formatRecord({
    tag,
    version,
    releaseSha: env.RELEASE_SHA,
    workingDirectory: env.WORKING_DIRECTORY || '.',
    packages,
  });
  const record = parseRecord(text, { tag, tagPrefix }); // the same checks a resume makes
  const existing = fetchRecordText(env.GITHUB_REPOSITORY, tag, exec);
  if (existing !== null) {
    const old = parseRecord(existing, { tag, tagPrefix });
    if (old.releaseSha !== record.releaseSha || JSON.stringify(old.packages) !== JSON.stringify(record.packages)) {
      throw new Error(`Release ${tag} already has a different ${RECORD_ASSET}. Refusing to replace it.`);
    }
    console.log(`Release ${tag} already has this ${RECORD_ASSET}.`);
    return;
  }
  const dir = mkdtempSync(path.join(tmpdir(), 'lib-publish-record-'));
  try {
    const file = path.join(dir, RECORD_ASSET);
    writeFileSync(file, text);
    let hasRelease = true;
    try {
      exec('gh', ['release', 'view', tag, '--repo', env.GITHUB_REPOSITORY, '--json', 'tagName']);
    } catch {
      hasRelease = false;
    }
    if (!hasRelease) {
      exec('gh', [
        'release', 'create', tag, '--repo', env.GITHUB_REPOSITORY, '--verify-tag', '--title', tag,
        '--notes', releaseNotes(env.NOTES),
      ]);
    }
    exec('gh', ['release', 'upload', tag, file, '--repo', env.GITHUB_REPOSITORY]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`Release ${tag}: ${RECORD_ASSET} attached.`);
}

/** Release body: semantic-release's notes when the plan generated them, then the record line. */
export function releaseNotes(notes) {
  const record = `Published by lib-publish. ${RECORD_ASSET} is the recovery record (resume_tag).`;
  const text = typeof notes === 'string' ? notes.trim() : '';
  return text ? `${text}\n\n${record}` : record;
}

function requireVersion(env) {
  const version = parseVersion(env.VERSION);
  if (!version || version !== env.VERSION) throw new Error('VERSION must be X.Y.Z.');
  return version;
}

function commandApply(env) {
  const version = requireVersion(env);
  writeVersions(readPackages(process.cwd(), parsePackageDirs(env.PACKAGES)), version);
  console.log(`Set ${version} in every listed package.json (not committed).`);
}

function commandTag(env, git = runGit) {
  assertMainRef(env.GITHUB_REF);
  const version = requireVersion(env);
  const tagPrefix = checkTagPrefix(env.TAG_PREFIX || 'v');
  const tag = tagNameFor(version, tagPrefix);
  if (env.TAG !== tag) throw new Error(`TAG ${env.TAG} does not match VERSION ${version}.`);
  const sourceSha = env.SOURCE_SHA;
  if (!/^[0-9a-f]{40}$/.test(sourceSha ?? '')) throw new Error('SOURCE_SHA is invalid.');
  const head = git(['rev-parse', 'HEAD']);
  if (head !== sourceSha) throw new Error(`Checked out ${head}, expected ${sourceSha}.`);
  git(['merge-base', '--is-ancestor', sourceSha, 'origin/main']);

  const packages = readPackages(process.cwd(), parsePackageDirs(env.PACKAGES));
  let releaseSha = sourceSha;
  const refs = [];
  // A re-run of this job (for example after the record step failed) finds
  // its own bump already tagged: the tag's commit is the release commit for
  // VERSION on top of SOURCE_SHA. Keep it instead of making a second bump.
  const tagged = tagCommitFor(git)(tag);
  const alreadyBumped =
    truthy(env.NEEDS_BUMP_COMMIT) &&
    tagged !== null &&
    git(['rev-parse', `${tagged}^`]) === sourceSha &&
    git(['log', '-1', '--format=%s', tagged]) === formatReleaseCommitMessage(version);
  if (alreadyBumped) {
    git(['merge-base', '--is-ancestor', tagged, 'origin/main']);
    console.log(`${tag} already tags this release's bump commit ${tagged}: nothing to push.`);
    setOutput('release_sha', tagged);
    return;
  }
  if (truthy(env.NEEDS_BUMP_COMMIT)) {
    writeVersions(packages, version);
    git(['add', '--', ...packages.map((pkg) => path.relative(process.cwd(), pkg.file))]);
    git(['commit', '-m', formatReleaseCommitMessage(version)]);
    releaseSha = git(['rev-parse', 'HEAD']);
    refs.push('HEAD:main');
  }
  const existing = tagCommitFor(git)(tag);
  if (existing && existing !== releaseSha) {
    throw new Error(`Tag ${tag} already points at ${existing}, expected ${releaseSha}. Refusing to move it.`);
  }
  if (!existing) {
    git(['tag', '-a', tag, '-m', tag, releaseSha]);
    refs.push(`refs/tags/${tag}`);
  }
  if (refs.length > 0) git(atomicPushArgs(refs, tagPrefix));
  console.log(`Tagged ${tag} at ${releaseSha}.`);
  setOutput('release_sha', releaseSha);
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const command = argv[0];
  if (command === 'plan') return commandPlan(env);
  if (command === 'apply') return commandApply(env);
  if (command === 'tag') return commandTag(env);
  if (command === 'check-packed') return commandCheckPacked(env);
  if (command === 'record') return recordRelease(env);
  throw new Error(`Unknown command '${command ?? ''}'. Use plan, apply, tag, check-packed or record.`);
}

if (runDirectly(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`::error::${escapeData(errorText(error))}`);
    process.exit(1);
  }
}
