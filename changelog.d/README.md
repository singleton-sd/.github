# changelog.d

Unreleased CHANGELOG entries, one file per PR (.github#309). Do not edit
[`CHANGELOG.md`](../CHANGELOG.md) in a feature PR: self-ci fails it.

Add `changelog.d/<N>.md` or `changelog.d/<N>-<slug>.md`, where `<N>` is
the issue or PR number (lowercase slug, words joined by `-`). Write the
entry as `CHANGELOG.md` entries are written: one or more `- **...**` list
items, LF line endings, no headings.

To fold, run `node scripts/changelog-fold.mjs` on a branch from main and
open a "fold changelog" PR with its output unchanged. It puts every fragment
under `## Unreleased` (highest number first, above the entries already
there) and deletes the fragments. Fold whenever wanted, for example before
a `v1.x.y` tag; `self-release` neither folds nor commits.
