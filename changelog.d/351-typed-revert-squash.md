- **commitlint: a typed revert fails when it may be squashed**
  (.github#351). **Behaviour change for callers on the default:** with
  `squash_merge` true, a one-commit PR whose commit is a typed
  `revert: <header>` with a `This reverts commit` line fails, and so does
  a multi-commit PR titled `revert…:`. A squash adds ` (#N)`, so the
  revert passes the push lint with a warning but cancels nothing, and the
  reverted commit still counts in the next release. This fails closed, as
  .github#314 does for git's own revert form. With `squash_merge: false`
  both pass as before.
