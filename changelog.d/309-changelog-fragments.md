- **CHANGELOG entries are fragment files** (.github#309). Every PR used to
  add a line at the top of `CHANGELOG.md`, so each merge put every other
  open PR in conflict and cost a main merge plus a full CI run. A PR now
  adds `changelog.d/<issue>-<slug>.md` (see [`changelog.d/README.md`](changelog.d/README.md)).
  `node scripts/changelog-fold.mjs` folds the fragments into
  `CHANGELOG.md` under `## Unreleased` in a "fold changelog" PR, run by
  hand; `self-release` still never commits. self-ci checks fragment names
  and contents, and fails a PR that changes `CHANGELOG.md` from
  `## Unreleased` down unless the change is exactly the fold of the
  fragments it deletes, or that modifies, renames or drops another PR's
  pending fragment. **Impact on open PRs:** a PR that still adds its entry to
  `CHANGELOG.md` fails self-ci once this lands; move the entry to a
  fragment.
