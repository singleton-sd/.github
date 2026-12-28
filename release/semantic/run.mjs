#!/usr/bin/env node
// Runs semantic-release for release-version.yml (.github#101).
//
// The caller's own release config is never read: every option is passed
// here, `extends` is blanked, and a caller config file fails the run.
// npm lifecycle scripts are off (npm_config_ignore_scripts) so `npm version`
// runs no caller code while the App token is in the environment.
//
// MODE=release  real run in the checked-out caller on its default branch.
// MODE=local    release into a throwaway bare copy of the checkout, with no
//               GitHub plugin and no token. Nothing leaves the runner. With
//               EXPORT_DIR set, the release commit and tag are written there
//               as a git bundle (release.bundle) plus the notes (notes.md):
//               release-version.yml's push job verifies and pushes them with
//               no npm code in the job that holds id-token (.github#110).
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDefaultSearchPlaces } from 'cosmiconfig';
import semanticRelease from 'semantic-release';
import { errorText, escapeData, printable, withCommandsStopped } from '../../scripts/workflow-command.mjs';
import { hardenGitEnv } from './git-env.mjs';
import { milestoneVersion } from './plugins/analyze.mjs';
import {
  RELEASE_COMMITTER_EMAIL,
  allowedFiles,
  normalizeWorkingDirectory,
  checkLockfile,
  checkPackageJson,
  parseNameStatusZ,
} from '../../scripts/release-version-push.mjs';

export { hardenGitEnv };

const HERE = fileURLToPath(new URL('.', import.meta.url));
const TAG_PREFIX_RE = /^(?:[a-z0-9][a-z0-9-]*-)?v$/;

const git = (cwd, args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: hardenGitEnv(process.env) }).trim();

export function checkInputs({ tagPrefix, workingDirectory, releaseType, sourceSha = '' }) {
  if (sourceSha && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sourceSha)) {
    throw new Error(`source_sha must be a full commit SHA (got '${sourceSha}').`);
  }
  if (!TAG_PREFIX_RE.test(tagPrefix)) throw new Error(`Invalid tag_prefix '${tagPrefix}': use 'v' or '<name>-v'.`);
  if (workingDirectory.startsWith('/') || workingDirectory.split(/[\\/]/).includes('..')) {
    throw new Error(`working_directory '${workingDirectory}' must stay inside the repository.`);
  }
  if (releaseType && !['auto', 'patch', 'minor', 'major'].includes(releaseType)) {
    throw new Error(`release_type must be empty, auto, patch, minor or major (got '${releaseType}').`);
  }
}

/** 'auto' (a workflow_dispatch choice can't be empty for actionlint) means commit types decide. */
export const normalizeReleaseType = (releaseType) => (releaseType === 'auto' ? '' : releaseType);

/**
 * Only a milestone whose title starts with v<digit> asks for a release.
 * Others ("Visual polish") are planning milestones: closing one is a no-op.
 * A v<digit> title that is malformed or not the next version still fails.
 */
export const isReleaseMilestone = (title) => /^v\d/.test(String(title ?? '').trim());

// The documented callers' concurrency group (docs/assets.md, docs/release.md)
// keeps a closed milestone in the release queue when its raw title starts
// with a space or v<digit>; GitHub's startsWith ignores case. Where that
// disagrees with isReleaseMilestone, the run warns (.github#307, .github#328).
const callerQueues = (title) => /^( |v\d)/i.test(String(title ?? ''));

/** A warning when the caller's group and this run disagree about the title, or ''. */
export function milestoneQueueWarning(title) {
  if (!title) return '';
  const shown = printable(String(title));
  if (callerQueues(title) && !isReleaseMilestone(title)) {
    return `::warning::Milestone "${shown}" joined the release queue but is not a release milestone (v<digit>, lowercase, after trimming): this run releases nothing, and it may have replaced a waiting push run, whose release then waits for the next push. Rename the milestone so it doesn't start with V<digit> or a space (.github#328).\n`;
  }
  if (!callerQueues(title) && isReleaseMilestone(title)) {
    return `::warning::Milestone "${shown}" releases, but its title starts with whitespace other than a space, so the caller's group ran it outside the release queue, possibly at the same time as another release run. Rename the milestone so it starts with v<version> (.github#307).\n`;
  }
  return '';
}

/** Fail when the caller ships its own semantic-release config. */
export function refuseCallerConfig(repoRoot, workingDirectory) {
  for (const dir of new Set([repoRoot, resolve(repoRoot, workingDirectory)])) {
    // Every place semantic-release's cosmiconfig search looks. A JS/TS config
    // would run as soon as it is loaded, so refuse before semantic-release starts.
    const found = getDefaultSearchPlaces('release').filter((f) => f !== 'package.json' && existsSync(join(dir, f)));
    const pkgPath = join(dir, 'package.json');
    if (existsSync(pkgPath) && JSON.parse(readFileSync(pkgPath, 'utf8')).release !== undefined) {
      found.push('package.json "release" key');
    }
    if (found.length) {
      throw new Error(
        `${dir}: remove ${found.join(', ')}. release-version.yml owns the semantic-release config; callers set inputs only.`,
      );
    }
  }
}

const semverKey = (v) => v.split('.').map(Number);
const semverCmp = (a, b) => {
  const [x, y] = [semverKey(a), semverKey(b)];
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};

/**
 * When no release tag exists, tag a local seed so semantic-release starts from
 * the right version. A repo that released before with bare `X.Y.Z` tags (no
 * prefix, e.g. release-it) gets `v<highest>` on that tag's commit, so it
 * continues from it instead of restarting at 0.0.1 (.github#112). Otherwise
 * 0.0.0 goes on the root commit, so the first release is 0.x, not 1.0.0.
 * Local only: analyze.mjs deletes the seed before anything is pushed.
 *
 * Returns the seed tag ('' when none) and, for a bare seed, the real tag it
 * stands for: notes.mjs links the compare page to that one (.github#191).
 */
export function seedTag(cwd, tagPrefix) {
  const tags = git(cwd, ['tag', '--list', `${tagPrefix}*`])
    .split('\n')
    .filter((t) => /^\d+\.\d+\.\d+$/.test(t.slice(tagPrefix.length)));
  if (tags.length) return { seed: '', previousTag: '' };
  if (tagPrefix === 'v') {
    const bare = git(cwd, ['tag', '--list', '--merged', 'HEAD'])
      .split('\n')
      .filter((t) => /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(t))
      .sort(semverCmp);
    if (bare.length) {
      const last = bare[bare.length - 1];
      const seed = `v${last}`;
      git(cwd, ['tag', seed, `${last}^{commit}`]);
      return { seed, previousTag: last };
    }
  }
  const root = git(cwd, ['rev-list', '--max-parents=0', 'HEAD']).split('\n').pop();
  const seed = `${tagPrefix}0.0.0`;
  git(cwd, ['tag', seed, root]);
  return { seed, previousTag: '' };
}

const RELEASE_SUBJECT = /^chore\(release\): ((?:[a-z0-9][a-z0-9-]*-)?v(\d+\.\d+\.\d+)) \[skip ci\]$/;

/**
 * One commit passes the push job's release-commit checks
 * (scripts/release-version-push.mjs verify) for this run's package: the
 * singleton-release committer (.github#217), this tag_prefix, and only the
 * files allowedFiles() gives for this working_directory.
 */
function isReleaseCommit(cwd, c, { tagPrefix, allowed, changelog }) {
  // Only the plan job commits as the App; a PR merged with a release-looking
  // message gets GitHub's committer, so it does not count (.github#217).
  if (git(cwd, ['log', '-1', '--format=%ce', c]) !== RELEASE_COMMITTER_EMAIL) return false;
  const m = RELEASE_SUBJECT.exec(git(cwd, ['log', '-1', '--format=%B', c]));
  if (!m) return false;
  const [, tag, version] = m;
  // Another package's release (another tag prefix) does not count: in a
  // workspace its version bump can change how this package resolves (.github#217).
  if (tag !== `${tagPrefix}${version}`) return false;
  if (!git(cwd, ['tag', '--points-at', c]).split('\n').includes(tag)) return false;
  const parents = git(cwd, ['rev-list', '--parents', '-n', '1', c]).split(' ').slice(1);
  if (parents.length !== 1) return false;
  try {
    // NUL-separated, so no path is quoted; anything unparseable fails closed (.github#232).
    const changes = parseNameStatusZ(
      git(cwd, ['diff-tree', '-z', '--no-commit-id', '--no-renames', '-r', '--name-status', parents[0], c]),
    );
    // This package's CHANGELOG.md is part of the commit, and nothing outside
    // allowedFiles() (as the push job checks).
    if (!changes.some(({ file }) => file === changelog)) return false;
    for (const { status, file } of changes) {
      if (!allowed.has(file) || status === 'D') return false;
      if (file === changelog) continue;
      if (status !== 'M') return false;
      const before = git(cwd, ['show', `${parents[0]}:${file}`]);
      const after = git(cwd, ['show', `${c}:${file}`]);
      if (file.split('/').pop() === 'package.json') checkPackageJson(before, after, version, file);
      else checkLockfile(before, after, version, file);
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * True when HEAD is `base` plus only this package's release commits from
 * release-version: each is committed by the singleton-release App, carries
 * this run's tag prefix and passes the push job's checks for this
 * working_directory, so it changes CHANGELOG.md and version fields only.
 * Such a release (an earlier caller run's that did not share the caller's
 * concurrency group) can land between the build and this run without
 * changing what was built (.github#196). Another package's release in the
 * same repository does not count (.github#217): the run releases nothing and
 * the next run builds and releases the new tip.
 */
export function onlyReleaseCommitsSince(cwd, base, { tagPrefix = 'v', workingDirectory = '.', bumpPackageJson = true } = {}) {
  try {
    git(cwd, ['merge-base', '--is-ancestor', base, 'HEAD']);
  } catch {
    return false;
  }
  const files = allowedFiles({ workingDirectory, bumpPackageJson });
  const opts = { tagPrefix, allowed: new Set(files), changelog: files[0] };
  return git(cwd, ['rev-list', 'HEAD', `^${base}`])
    .split('\n')
    .filter(Boolean)
    .every((c) => isReleaseCommit(cwd, c, opts));
}

export function buildOptions({ branch, tagPrefix, workingDirectory, bumpPackageJson, repositoryUrl, github, notesRepositoryUrl = '' }) {
  // The same paths allowedFiles() gives, so push-job verify and the
  // source_sha gate accept this commit (.github#245).
  workingDirectory = normalizeWorkingDirectory(workingDirectory);
  const wd = workingDirectory === '.' ? '' : `${workingDirectory}/`;
  const changelogFile = `${wd}CHANGELOG.md`;
  const assets = [changelogFile];
  if (bumpPackageJson) assets.push(`${wd}package.json`, `${wd}package-lock.json`, `${wd}npm-shrinkwrap.json`);
  const plugins = [
    [join(HERE, 'plugins/analyze.mjs'), { tagPrefix }],
    [
      join(HERE, 'plugins/notes.mjs'),
      { preset: 'conventionalcommits', ...(notesRepositoryUrl ? { repositoryUrl: notesRepositoryUrl } : {}) },
    ],
    ['@semantic-release/changelog', { changelogFile, changelogTitle: '# Changelog' }],
  ];
  if (bumpPackageJson) plugins.push(['@semantic-release/npm', { npmPublish: false, pkgRoot: workingDirectory }]);
  plugins.push([
    '@semantic-release/git',
    { assets, message: 'chore(release): ${nextRelease.gitTag} [skip ci]' },
  ]);
  if (github) {
    plugins.push([
      '@semantic-release/github',
      { successComment: false, failComment: false, failTitle: false, releasedLabels: false, labels: false },
    ]);
  }
  return {
    extends: '',
    branches: [branch],
    tagFormat: `${tagPrefix}\${version}`,
    repositoryUrl,
    plugins,
  };
}

/** Bare copy of the checkout with `branch` at HEAD, and a work clone of it. */
function localCopy(cwd, branch) {
  const dir = mkdtempSync(join(tmpdir(), 'release-version-'));
  const bare = join(dir, 'origin.git');
  const work = join(dir, 'work');
  const head = git(cwd, ['rev-parse', 'HEAD']);
  git(dir, ['clone', '--quiet', '--bare', '--no-local', cwd, bare]);
  git(bare, ['update-ref', `refs/heads/${branch}`, head]);
  git(bare, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
  git(dir, ['clone', '--quiet', '--branch', branch, bare, work]);
  return { bare, work };
}

/**
 * Write the local release for the push job: release.bundle holds the branch
 * tip (the release commit) and the tag, with the source commit as its only
 * prerequisite; notes.md holds the release notes.
 */
export function exportRelease({ cwd, exportDir, branch, tag, sourceSha, notes }) {
  mkdirSync(exportDir, { recursive: true });
  const releaseSha = git(cwd, ['rev-parse', `refs/heads/${branch}`]);
  const tagSha = git(cwd, ['rev-parse', `refs/tags/${tag}^{commit}`]);
  if (tagSha !== releaseSha) throw new Error(`Tag ${tag} is at ${tagSha}, not the release commit ${releaseSha}.`);
  const bundle = join(exportDir, 'release.bundle');
  git(cwd, ['bundle', 'create', bundle, `refs/heads/${branch}`, `refs/tags/${tag}`, `^${sourceSha}`]);
  writeFileSync(join(exportDir, 'notes.md'), `${String(notes ?? '').trim()}\n`);
  return { releaseSha, bundle };
}

/** Environment for semantic-release: no CI variables when not running as CI (local mode, tests). */
function releaseEnv(env, ci) {
  const out = hardenGitEnv({ ...env, npm_config_ignore_scripts: 'true' });
  if (!ci) {
    for (const key of Object.keys(out)) {
      if (/^(GITHUB_|RUNNER_|CI$|GH_TOKEN$|GITHUB_TOKEN$|GIT_CREDENTIALS$)/.test(key)) delete out[key];
    }
  }
  return out;
}

export async function run({
  cwd,
  env = process.env,
  mode = 'release',
  branch = 'main',
  tagPrefix = 'v',
  workingDirectory = '.',
  bumpPackageJson = true,
  releaseType = '',
  milestoneTitle = '',
  // Only a milestone event's group reads the title; others are always queued.
  eventName = '',
  expectedSourceSha = '',
  repositoryUrl,
  github = mode === 'release',
  ci = mode === 'release',
  exportDir = '',
  stdout = process.stdout,
  stderr = process.stderr,
}) {
  checkInputs({ tagPrefix, workingDirectory, releaseType, sourceSha: expectedSourceSha });
  if (exportDir && mode !== 'local') throw new Error('exportDir needs mode local.');
  refuseCallerConfig(cwd, workingDirectory);
  releaseType = normalizeReleaseType(releaseType);
  if (eventName === 'milestone') stdout.write(milestoneQueueWarning(milestoneTitle));
  if (milestoneTitle && !isReleaseMilestone(milestoneTitle)) {
    stdout.write(`Milestone "${printable(milestoneTitle)}" does not start with v<version>: not a release milestone, nothing to do.\n`);
    return { released: false, version: '', tag: '', cwd, sourceSha: '', releaseSha: '' };
  }
  const sourceSha = git(cwd, ['rev-parse', 'HEAD']);
  // The caller built and tested expectedSourceSha before this run (.github#196).
  // Anything else on the branch tip is untested here. A milestone or a forced
  // release_type would not carry over to the next push run, so that fails and
  // a person re-runs it; a plain push releases nothing and warns, and the run
  // for the newer commit builds and releases it.
  if (expectedSourceSha && expectedSourceSha !== sourceSha && !onlyReleaseCommitsSince(cwd, expectedSourceSha, { tagPrefix, workingDirectory, bumpPackageJson })) {
    const moved = `The branch tip is ${sourceSha}, not the built commit ${expectedSourceSha}`;
    // Re-closing a milestone that is already released stays a no-op (analyze.mjs).
    let target = '';
    try {
      target = milestoneTitle ? milestoneVersion(milestoneTitle) : '';
    } catch {
      // A malformed v<digit> title fails below, as analyze.mjs would.
    }
    if (target && git(cwd, ['tag', '--list', `${tagPrefix}${target}`])) {
      stdout.write(`Milestone ${target} is already released: nothing to do.\n`);
      return { released: false, version: '', tag: '', cwd, sourceSha: '', releaseSha: '' };
    }
    if (milestoneTitle || releaseType) {
      throw new Error(
        `${moved}. This run asked for ${milestoneTitle ? `milestone "${milestoneTitle}"` : `release_type ${releaseType}`}, which the next run would not. A re-run keeps the old commit: re-close the milestone or start a new manual run so it builds the new tip.`,
      );
    }
    stdout.write(
      `::warning::${moved}: nothing released here. The run for the newer commit builds and releases it; if none started ([skip ci], a GITHUB_TOKEN push), the next merge or a manual run does.\n`,
    );
    return { released: false, version: '', tag: '', cwd, sourceSha: '', releaseSha: '' };
  }
  let releaseCwd = cwd;
  let url = repositoryUrl;
  if (mode === 'local') {
    const copy = localCopy(cwd, branch);
    releaseCwd = copy.work;
    url = `file://${copy.bare}`;
  }
  const { seed, previousTag } = seedTag(releaseCwd, tagPrefix);
  const options = buildOptions({
    branch,
    tagPrefix,
    workingDirectory,
    bumpPackageJson,
    repositoryUrl: url,
    github,
    // Local mode pushes into a file:// copy; the notes still link to the real repository.
    notesRepositoryUrl: mode === 'local' && repositoryUrl ? repositoryUrl : '',
  });
  if (!ci) options.ci = false;
  // semantic-release logs every commit message ("Analyzing commit: ..."), so
  // commands stay stopped while it runs (.github#247). Its plugins here print
  // no workflow command and write no GITHUB_OUTPUT.
  const result = await withCommandsStopped(
    (line) => stdout.write(line),
    () =>
      semanticRelease(options, {
        cwd: releaseCwd,
        env: {
          ...releaseEnv(env, ci),
          RELEASE_FORCE_TYPE: releaseType,
          RELEASE_MILESTONE_TITLE: milestoneTitle,
          RELEASE_SEED_TAG: seed,
          RELEASE_NOTES_PREVIOUS_TAG: previousTag,
        },
        stdout,
        stderr,
      }),
  );
  if (!result || !result.nextRelease) {
    return { released: false, version: '', tag: '', cwd: releaseCwd, sourceSha, releaseSha: '' };
  }
  const tag = result.nextRelease.gitTag;
  let releaseSha = '';
  if (exportDir) {
    ({ releaseSha } = exportRelease({
      cwd: releaseCwd,
      exportDir,
      branch,
      tag,
      sourceSha,
      notes: result.nextRelease.notes,
    }));
  }
  return {
    released: true,
    version: result.nextRelease.version,
    tag,
    cwd: releaseCwd,
    sourceSha,
    releaseSha,
  };
}

async function main() {
  const e = process.env;
  // Started from the tooling folder, not the caller: cosmiconfig reads its
  // meta config (.config.*, .config/config.*) from process.cwd().
  if (!e.CALLER_DIR) throw new Error('CALLER_DIR is required.');
  const out = await run({
    cwd: resolve(e.CALLER_DIR),
    mode: e.MODE === 'local' ? 'local' : 'release',
    branch: e.DEFAULT_BRANCH || 'main',
    tagPrefix: e.TAG_PREFIX || 'v',
    workingDirectory: e.WORKING_DIRECTORY || '.',
    bumpPackageJson: e.BUMP_PACKAGE_JSON !== 'false',
    releaseType: e.RELEASE_TYPE || '',
    milestoneTitle: e.MILESTONE_TITLE || '',
    eventName: e.GITHUB_EVENT_NAME || '',
    expectedSourceSha: e.EXPECTED_SOURCE_SHA || '',
    repositoryUrl: e.REPOSITORY_URL || undefined,
    exportDir: e.EXPORT_DIR || '',
    // One stream: the runner sees semantic-release's errors between the
    // stop-commands lines, in order (.github#247).
    stdout: process.stdout,
    stderr: process.stdout,
  });
  const lines = [
    `released=${out.released}`,
    `version=${out.version}`,
    `tag=${out.tag}`,
    `source_sha=${out.sourceSha}`,
    `release_sha=${out.releaseSha}`,
  ];
  console.log(lines.join('\n'));
  if (e.GITHUB_OUTPUT) appendFileSync(e.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    // stdout, after the guard's resume line on the same stream (.github#247).
    for (const err of error.errors ?? [error]) process.stdout.write(`::error::${escapeData(errorText(err))}\n`);
    process.exit(1);
  });
}
