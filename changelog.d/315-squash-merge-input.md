- **commitlint: `squash_merge` input** (.github#315). The one-commit
  squash-header check (.github#257) and the title length check (.github#252)
  leave room for the ` (#N)` a squash merge adds, which is stricter than
  needed in a repo that lands every PR with a merge commit or a rebase. A
  caller sets `squash_merge: false` to skip the squash-header check and
  give a multi-commit PR's title the full 100 characters. The default,
  `true`, keeps today's behaviour, so callers need no change, except that
  a repo whose `allow_squash_merge` reads `false` (event or API) is
  treated as `false`. This repo's self-test sets `false` (merge commits
  only).
  docs/release.md#commit-types also says that git's revert forms are not
  length-checked and should land with a merge commit or a rebase.
