#!/usr/bin/env node
/**
 * Conventional-commit release planner for lib-publish.yml (FR-LIB-01..05).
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
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_REGISTRY = 'https://npm.pkg.github.com';
const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;
const PACKAGE_DIR_RE = /^[A-Za-z0-9._@+/-]+$/;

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

/**
 * fix/perf = patch, feat = minor. Returns 'breaking' for feat!/BREAKING CHANGE
 * so the caller decides; it never returns 'major' by itself.
 * @returns {Increment | 'breaking' | null}
 */
export function deriveIncrement(messages) {
  /** @type {Increment | null} */
  let bump = null;
  for (const message of messages) {
    if (isReleaseCommitMessage(message)) continue;
    const subject = message.split('\n')[0] ?? '';
    const match = subject.match(/^([a-z]+)(?:\([^)]*\))?(!)?:\s+.+$/i);
    if (match?.[2] || /^breaking[ -]change:/im.test(message)) return 'breaking';
    if (!match) continue;
    const type = match[1].toLowerCase();
    if (type === 'feat') bump = 'minor';
    if ((type === 'fix' || type === 'perf') && bump === null) bump = 'patch';
  }
  return bump;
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
 * @param {string[]} args.messages      commit messages since the latest tag
 * @param {string} args.headMessage
 * @param {(name: string, version: string) => boolean} args.isPublished
 * @param {(tag: string) => string | null} args.tagCommit
 * @param {string} args.headSha
 */
export function planRelease({
  packages,
  tags,
  messages,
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
    return {
      ...retry,
      publish: retry.publish.filter((name) => missingFromTag(latest).includes(name)),
      ...(dispatchRequest ? { pendingRequest: true } : {}),
    };
  }

  const increment = resolveIncrement({
    derived: deriveIncrement(messages),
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
    increment,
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
  const packages = dirs.map((dir) => {
    const file = path.join(root, dir, 'package.json');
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

export function getCommitMessages(sinceTag, git = runGit) {
  const out = git(['log', sinceTag ? `${sinceTag}..HEAD` : 'HEAD', '--format=%B%x1e']);
  return out
    ? out
        .split('\x1e')
        .map((message) => message.trim())
        .filter(Boolean)
    : [];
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

function commandPlan(env) {
  const dryRun = truthy(env.DRY_RUN);
  if (!dryRun) assertMainRef(env.GITHUB_REF);
  const root = process.cwd();
  const packages = readPackages(root, parsePackageDirs(env.PACKAGES));
  const registry = env.REGISTRY || DEFAULT_REGISTRY;
  const tagPrefix = checkTagPrefix(env.TAG_PREFIX || 'v');
  const tagList = runGit(['tag', '--list', `${tagPrefix}*`]);
  const tags = tagList ? tagList.split('\n').filter(Boolean) : [];
  const latest = versionsFromTags(tags, tagPrefix).at(-1) ?? null;
  const plan = planRelease({
    packages,
    tags,
    messages: getCommitMessages(latest ? tagNameFor(latest, tagPrefix) : null),
    headMessage: runGit(['log', '-1', '--format=%B']),
    headSha: runGit(['rev-parse', 'HEAD']),
    isPublished: (name, version) => {
      try {
        return packageIsPublished(name, version, registry);
      } catch (error) {
        // dry_run must not need registry access (self-test, pull requests).
        if (!dryRun) throw error;
        console.log(`::warning::dry_run: could not look up ${name}@${version}; treating it as unpublished.`);
        return false;
      }
    },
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
  const dirs = packages.filter((pkg) => plan.publish.includes(pkg.name)).map((pkg) => pkg.dir);
  console.log(
    `${dryRun ? 'Dry-run' : 'Planned'} ${plan.tag} for ${packages.map((p) => p.name).join(', ')}` +
      `${plan.first ? ' [first release]' : ''}${plan.retry ? ' [retry]' : ''}; ` +
      `to publish: ${plan.publish.join(', ') || 'none'}`,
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
  setOutput(
    'publish_names',
    packages.filter((pkg) => plan.publish.includes(pkg.name)).map((pkg) => pkg.name).join(','),
  );
  setOutput('publish_count', String(dirs.length));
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
  throw new Error(`Unknown command '${command ?? ''}'. Use plan, apply or tag.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    main();
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
