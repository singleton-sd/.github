// Rules for the pull request title check in commitlint.yml (.github#192):
// the shared commit rules, with these changes.
// - No 100-character header limit here. Dependabot shortens its commit
//   header but not its PR title, and a one-commit PR lands under its commit
//   header. commitlint.yml checks the length itself for PRs with more than
//   one commit, allowing for the " (#N)" a squash merge adds (unless the
//   caller sets squash_merge: false, .github#315).
// - commitlint's default ignores are off. They skip "Merge branch ...",
//   "Merge pull request ...", "Reapply ...", "Automatic merge ..." and
//   fixup!/squash!/amend! messages: right for merge commits, wrong for a
//   title that becomes the squash commit, which then carries no type.
// GitHub's Revert button title (Revert "<header>") is allowed by
// commitlint.yml itself, and only for a one-commit PR: see the step.
import base from './commitlint.config.mjs';

export default {
  ...base,
  defaultIgnores: false,
  // The commit config's ignores (merge commits, GitHub's revert form) do not
  // apply to a title either.
  ignores: [],
  rules: { ...base.rules, 'header-length': [0], 'revert-released': [0] },
};
