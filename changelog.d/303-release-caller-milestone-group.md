- **docs/release.md caller: a planning milestone no longer replaces a
  waiting push run** (.github#303). The documented job-level group now uses
  the same rule as the assets.md caller: a closed milestone whose title
  isn't `v<digit>` (or a leading space) gets a `release-noop-<run_id>` group
  of its own. GitHub keeps only the newest waiting run in a group, so before
  this, closing "Visual polish" could drop a waiting push run's release
  until the next push. Callers copy the new block; release groups and `@v1`
  behaviour are unchanged. `scripts/release-docs.test.mjs` evaluates the
  group for release and planning titles, push and dispatch, and checks both
  docs share the rule. It also checks both callers against run.mjs's
  release-title rule; the known gaps (`V<digit>`, .github#328; leading
  whitespace, .github#307) are listed there. The evaluator moved to
  `scripts/concurrency-expr.mjs`.
