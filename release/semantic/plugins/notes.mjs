// Release notes for release-version.yml (.github#110). The plan job releases
// into a throwaway local copy, so semantic-release's repositoryUrl is a
// file:// path; the notes (and the CHANGELOG.md section built from them)
// must still link to the GitHub repository. pluginConfig.repositoryUrl, when
// set, is the URL the notes are written for.
//
// The first release after bare X.Y.Z tags starts from a local-only seed tag
// (run.mjs seedTag, e.g. v0.2.1 for 0.2.1) that is never pushed. The compare
// link would point at that seed and 404, so it names the real bare tag
// (RELEASE_NOTES_PREVIOUS_TAG) instead (.github#191).
//
// The first release of a repo with no tags starts from a local-only v0.0.0
// seed on the root commit, which never exists on GitHub either. Its heading
// links to the commit list of the new tag instead of a compare page
// (.github#268).
import { generateNotes as generate } from '@semantic-release/release-notes-generator';

/** lastRelease with its gitTag swapped for the real tag when it is the local seed. */
export function notesLastRelease(lastRelease = {}, env = {}) {
  const seed = env.RELEASE_SEED_TAG;
  const real = env.RELEASE_NOTES_PREVIOUS_TAG;
  if (!seed || !real || lastRelease.gitTag !== seed) return lastRelease;
  return { ...lastRelease, gitTag: real };
}

const COMMITS_URL = '{{host}}/{{owner}}/{{repository}}/commits/{{currentTag}}';

/** The notes plugin config, with the heading linked to the commit list when lastRelease is the root seed. */
export function notesConfig(config = {}, lastRelease = {}, env = {}) {
  const seed = env.RELEASE_SEED_TAG;
  if (!seed || env.RELEASE_NOTES_PREVIOUS_TAG || lastRelease.gitTag !== seed) return config;
  return { ...config, presetConfig: { ...config.presetConfig, compareUrlFormat: COMMITS_URL } };
}

export async function generateNotes(pluginConfig, context) {
  const { repositoryUrl, ...rest } = pluginConfig;
  const config = notesConfig(rest, context.lastRelease, context.env);
  const lastRelease = notesLastRelease(context.lastRelease, context.env);
  const options = repositoryUrl ? { ...context.options, repositoryUrl } : context.options;
  return generate(config, { ...context, lastRelease, options });
}
