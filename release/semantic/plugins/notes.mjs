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
import { generateNotes as generate } from '@semantic-release/release-notes-generator';

/** lastRelease with its gitTag swapped for the real tag when it is the local seed. */
export function notesLastRelease(lastRelease = {}, env = {}) {
  const seed = env.RELEASE_SEED_TAG;
  const real = env.RELEASE_NOTES_PREVIOUS_TAG;
  if (!seed || !real || lastRelease.gitTag !== seed) return lastRelease;
  return { ...lastRelease, gitTag: real };
}

export async function generateNotes(pluginConfig, context) {
  const { repositoryUrl, ...config } = pluginConfig;
  const lastRelease = notesLastRelease(context.lastRelease, context.env);
  const options = repositoryUrl ? { ...context.options, repositoryUrl } : context.options;
  return generate(config, { ...context, lastRelease, options });
}
