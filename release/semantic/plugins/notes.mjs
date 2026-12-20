// Release notes for release-version.yml (.github#110). The plan job releases
// into a throwaway local copy, so semantic-release's repositoryUrl is a
// file:// path; the notes (and the CHANGELOG.md section built from them)
// must still link to the GitHub repository. pluginConfig.repositoryUrl, when
// set, is the URL the notes are written for.
import { generateNotes as generate } from '@semantic-release/release-notes-generator';

export async function generateNotes(pluginConfig, context) {
  const { repositoryUrl, ...config } = pluginConfig;
  if (!repositoryUrl) return generate(config, context);
  return generate(config, { ...context, options: { ...context.options, repositoryUrl } });
}
