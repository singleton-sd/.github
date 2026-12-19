// analyzeCommits wrapper for release-version.yml (.github#101).
//
// Commit types pick the bump through @semantic-release/commit-analyzer
// (conventionalcommits preset): fix/perf = patch, feat = minor. Two rules on
// top (Pato, 20 Dec 2026 AEDT):
//   - A major is never automatic. A breaking commit fails the run unless a
//     milestone or a manual run (release_type: major) asks for it.
//   - A closed milestone named "vX.Y.Z ..." releases exactly X.Y.Z, which
//     must be the next patch, minor or major after the latest release.
//     Re-closing a milestone whose version is already tagged is a no-op.
import { execFileSync } from 'node:child_process';
import SemanticReleaseError from '@semantic-release/error';
import { analyzeCommits as conventionalAnalyze } from '@semantic-release/commit-analyzer';
import semver from 'semver';

export const RELEASE_TYPES = ['patch', 'minor', 'major'];
const MILESTONE_RE = /^v(\d+\.\d+\.\d+)(?=$|[\s:\u2013\u2014-])/;

/** Parse the leading vX.Y.Z of a milestone title, or throw. */
export function milestoneVersion(title) {
  const match = MILESTONE_RE.exec(String(title ?? '').trim());
  if (!match || !semver.valid(match[1])) {
    throw new SemanticReleaseError(
      `Milestone title "${title}" must start with the version it releases, e.g. "v1.0.0 - MVP".`,
      'EMILESTONETITLE',
    );
  }
  return match[1];
}

/** The release type that turns `last` into `target`, or throw. */
export function typeForTarget(last, target) {
  const base = last ?? '0.0.0';
  if (!semver.gt(target, base)) {
    throw new SemanticReleaseError(
      `Milestone version ${target} is not higher than the latest release ${base}.`,
      'EMILESTONELOWER',
    );
  }
  const type = RELEASE_TYPES.find((t) => semver.inc(base, t) === target);
  if (!type) {
    const allowed = RELEASE_TYPES.map((t) => semver.inc(base, t)).join(', ');
    throw new SemanticReleaseError(
      `Milestone version ${target} skips versions. After ${base} it must be one of: ${allowed}.`,
      'EMILESTONESKIP',
    );
  }
  return type;
}

/**
 * Decide the release type from the analyzer result and the forcing inputs.
 * Returns null for "no release".
 */
export function decide({ computed, forceType, milestoneTitle, last, tagExists }) {
  if (milestoneTitle) {
    const target = milestoneVersion(milestoneTitle);
    if (tagExists(target)) return { type: null, reason: `milestone ${target} is already released` };
    const type = typeForTarget(last, target);
    if (computed === 'major' && type !== 'major') {
      throw new SemanticReleaseError(
        `Commits since ${last ?? 'the start'} contain a breaking change, but milestone ${target} is a ${type} release. Name the milestone after the next major.`,
        'EBREAKINGNOTMAJOR',
      );
    }
    return { type, reason: `milestone ${target}` };
  }
  if (forceType) {
    if (!RELEASE_TYPES.includes(forceType)) {
      throw new SemanticReleaseError(`release_type must be patch, minor or major (got "${forceType}").`, 'EFORCETYPE');
    }
    if (computed === 'major' && forceType !== 'major') {
      throw new SemanticReleaseError(
        `Commits contain a breaking change, but release_type is ${forceType}. Use release_type: major.`,
        'EBREAKINGNOTMAJOR',
      );
    }
    return { type: forceType, reason: `release_type ${forceType}` };
  }
  if (computed === 'major') {
    throw new SemanticReleaseError(
      'A breaking change (feat! or BREAKING CHANGE) needs a major release. Majors are never automatic: close a milestone named after the next major, or run the workflow with release_type: major.',
      'EMAJORNOTFORCED',
    );
  }
  return { type: computed ?? null, reason: computed ? `commit types (${computed})` : 'no releasable commits' };
}

export async function analyzeCommits(pluginConfig, context) {
  const { env = {}, logger, lastRelease = {}, cwd } = context;
  const tagPrefix = pluginConfig.tagPrefix ?? 'v';
  const computed = await conventionalAnalyze({ preset: 'conventionalcommits' }, context);
  const tagExists = (version) =>
    execFileSync('git', ['tag', '--list', `${tagPrefix}${version}`], { cwd, env, encoding: 'utf8' }).trim() !== '';
  const { type, reason } = decide({
    computed,
    forceType: env.RELEASE_FORCE_TYPE || '',
    milestoneTitle: env.RELEASE_MILESTONE_TITLE || '',
    last: lastRelease.version || null,
    tagExists,
  });
  logger.log('Release type: %s (%s)', type ?? 'none', reason);
  return type;
}

// run.mjs tags 0.0.0 on the root commit (local only) when a repo has no
// release yet, so the first release is 0.x instead of 1.0.0. Drop it before
// @semantic-release/git and the core push with --tags.
export async function verifyRelease(pluginConfig, context) {
  const seed = context.env?.RELEASE_SEED_TAG;
  if (seed) {
    execFileSync('git', ['tag', '--delete', seed], { cwd: context.cwd, env: context.env, stdio: 'ignore' });
    context.logger.log('Removed the local seed tag %s', seed);
  }
}
