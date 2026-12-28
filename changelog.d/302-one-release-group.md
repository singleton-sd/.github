- **docs: one Release workflow per repository, one group for both
  callers** (.github#302). docs/release.md's caller now uses the same
  concurrency group as docs/assets.md's, `release-version-<ref>` with the
  planning-milestone rule, instead of a plain `release-version`. A new "One
  Release workflow per repository" section says why (a second workflow in
  the group would cancel the other's waiting run), that these callers
  release one package per repository (two packages: .github#372), and to
  rename the group only while no Release run is queued or in progress. `scripts/release-docs.test.mjs`
  checks that both callers' groups are identical. Workflows are unchanged.
