- **release-version warns when the caller's group misfiles a milestone**
  (.github#328, .github#307). The documented callers' concurrency group
  keeps a closed milestone in the release queue when its raw title starts
  with a space or `v<digit>`, and GitHub's `startsWith` ignores case. Where
  that disagrees with release-version's own rule (`v<digit>` after
  trimming), a milestone-event run now emits a `::warning::`. `V2 roadmap`
  or ` Visual polish` joined the queue but releases nothing, and may have
  replaced a waiting push run. A tab or NBSP before `v1.2.0` releases
  outside the queue. Behaviour is unchanged otherwise, for `@v1` callers
  too. docs/assets.md and docs/release.md say to avoid such titles. The
  rules moved to `release/semantic/milestone-title.mjs` (no dependencies),
  and the title is shown exactly (`%` encoded).
  `scripts/release-docs.test.mjs` now checks that the warning fires exactly
  where either documented group and the rule disagree, and lists those
  titles as accepted until the next major. Correction to the #303 entry: in
  docs/release.md's caller, a release milestone whose title starts with a
  tab or NBSP used to share `release-version` and now runs outside it;
  release-version warns about it.
