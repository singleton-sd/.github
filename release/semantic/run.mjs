#!/usr/bin/env node
// Runs semantic-release for release-version.yml (.github#101).
//
// The caller's own release config is never read: every option is passed
// here, `extends` is blanked, and a caller config file fails the run.
// npm lifecycle scripts are off (npm_config_ignore_scripts) so `npm version`
// runs no caller code while the App token is in the environment.
//
// MODE=release  real run in the checked-out caller on its default branch.
// MODE=local    dry run: release into a throwaway bare copy of the checkout,
//               with no GitHub plugin and no token. Nothing leaves the runner.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDefaultSearchPlaces } from 'cosmiconfig';
import semanticRelease from 'semantic-release';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const TAG_PREFIX_RE = /^(?:[a-z0-9][a-z0-9-]*-)?v$/;

/**
 * No repository-local git hooks or fsmonitor while the App token is around:
 * GIT_CONFIG_* entries outrank the checkout's own .git/config, and HUSKY=0
 * keeps a caller's husky commit-msg hook out of @semantic-release/git's commit.
 */
export function hardenGitEnv(env) {
  const out = { ...env, HUSKY: '0' };
  const extra = [
    ['core.hooksPath', '/dev/null'],
    ['core.fsmonitor', 'false'],
  ];
  let count = Number.parseInt(out.GIT_CONFIG_COUNT ?? '0', 10) || 0;
  for (const [key, value] of extra) {
    out[`GIT_CONFIG_KEY_${count}`] = key;
    out[`GIT_CONFIG_VALUE_${count}`] = value;
    count += 1;
  }
  out.GIT_CONFIG_COUNT = String(count);
  return out;
}

const git = (cwd, args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: hardenGitEnv(process.env) }).trim();

export function checkInputs({ tagPrefix, workingDirectory, releaseType }) {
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

/** Tag 0.0.0 on the root commit (local only) when no release tag exists, so the first release is 0.x, not 1.0.0. */
export function seedTag(cwd, tagPrefix) {
  const tags = git(cwd, ['tag', '--list', `${tagPrefix}*`])
    .split('\n')
    .filter((t) => /^\d+\.\d+\.\d+$/.test(t.slice(tagPrefix.length)));
  if (tags.length) return '';
  const root = git(cwd, ['rev-list', '--max-parents=0', 'HEAD']).split('\n').pop();
  const seed = `${tagPrefix}0.0.0`;
  git(cwd, ['tag', seed, root]);
  return seed;
}

export function buildOptions({ branch, tagPrefix, workingDirectory, bumpPackageJson, repositoryUrl, github }) {
  const wd = workingDirectory === '.' ? '' : `${workingDirectory.replace(/\/+$/, '')}/`;
  const changelogFile = `${wd}CHANGELOG.md`;
  const assets = [changelogFile];
  if (bumpPackageJson) assets.push(`${wd}package.json`, `${wd}package-lock.json`, `${wd}npm-shrinkwrap.json`);
  const plugins = [
    [join(HERE, 'plugins/analyze.mjs'), { tagPrefix }],
    ['@semantic-release/release-notes-generator', { preset: 'conventionalcommits' }],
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
  repositoryUrl,
  github = mode === 'release',
  ci = mode === 'release',
  stdout = process.stdout,
  stderr = process.stderr,
}) {
  checkInputs({ tagPrefix, workingDirectory, releaseType });
  refuseCallerConfig(cwd, workingDirectory);
  releaseType = normalizeReleaseType(releaseType);
  if (milestoneTitle && !isReleaseMilestone(milestoneTitle)) {
    stdout.write(`Milestone "${milestoneTitle}" does not start with v<version>: not a release milestone, nothing to do.\n`);
    return { released: false, version: '', tag: '', cwd };
  }
  let releaseCwd = cwd;
  let url = repositoryUrl;
  if (mode === 'local') {
    const copy = localCopy(cwd, branch);
    releaseCwd = copy.work;
    url = `file://${copy.bare}`;
  }
  const seed = seedTag(releaseCwd, tagPrefix);
  const options = buildOptions({
    branch,
    tagPrefix,
    workingDirectory,
    bumpPackageJson,
    repositoryUrl: url,
    github,
  });
  if (!ci) options.ci = false;
  const result = await semanticRelease(options, {
    cwd: releaseCwd,
    env: {
      ...releaseEnv(env, ci),
      RELEASE_FORCE_TYPE: releaseType,
      RELEASE_MILESTONE_TITLE: milestoneTitle,
      RELEASE_SEED_TAG: seed,
    },
    stdout,
    stderr,
  });
  if (!result || !result.nextRelease) return { released: false, version: '', tag: '', cwd: releaseCwd };
  return {
    released: true,
    version: result.nextRelease.version,
    tag: result.nextRelease.gitTag,
    cwd: releaseCwd,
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
    repositoryUrl: e.REPOSITORY_URL || undefined,
  });
  const lines = [`released=${out.released}`, `version=${out.version}`, `tag=${out.tag}`];
  console.log(lines.join('\n'));
  if (e.GITHUB_OUTPUT) appendFileSync(e.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    for (const err of error.errors ?? [error]) console.error(`::error::${err.message}`);
    process.exit(1);
  });
}
