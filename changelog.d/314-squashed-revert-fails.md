- **commitlint: a one-commit revert PR fails when it may be squashed**
  (.github#314). **Behaviour change for callers on the default:** a
  squash adds ` (#N)` to git's revert header, so the revert cancels
  nothing and the push lint on main fails it after the merge. With
  `squash_merge` true (the default) the one-commit squash check now fails
  such a PR at PR time, and the check stays red whichever merge button is
  used. Callers that land PRs with merge commits or rebases set
  `squash_merge: false` (and turn squash merging off); then the revert PR
  passes. A repo that keeps squash merging has no green path that still
  cancels: an admin
  merges past the check, editing a squash back to git's message
  (docs/release.md). This supersedes the .github#315 entry's "callers need no
  change" for revert PRs. The self-test's `squash_merge: false` is now
  pinned by a test.
