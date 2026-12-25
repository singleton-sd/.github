// Rules for the pull request title check in commitlint.yml (.github#192):
// the shared commit rules, with two changes.
// - No 100-character header limit here. Dependabot shortens its commit
//   header but not its PR title, and a one-commit PR lands under its commit
//   header. commitlint.yml checks the length itself for PRs with more than
//   one commit, allowing for the " (#N)" a squash merge adds.
// - commitlint's default ignores are off. They skip "Merge branch ...",
//   "Merge pull request ...", "Initial commit", "Revert \"...\"" and
//   fixup!/squash! messages: right for merge commits, wrong for a title
//   that becomes the squash commit, which then carries no release type.
import base from './commitlint.config.mjs';

export default {
  ...base,
  defaultIgnores: false,
  rules: { ...base.rules, 'header-max-length': [0] },
};
