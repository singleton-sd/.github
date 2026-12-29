# changelog.d

Unreleased CHANGELOG entries, one file per PR (.github#309). Do not add
entries to [`CHANGELOG.md`](../CHANGELOG.md) in a feature PR: self-ci fails
any change from its `## Unreleased` line down that is not a fold. Its header
above that line may change.

Add `changelog.d/<issue>-<slug>.md`: the issue number, then a lowercase slug
of words joined by `-` (for example `309-changelog-fragments.md`). The slug
lets two PRs for one issue add separate files. Write the entry as
`CHANGELOG.md` entries are written: one or more `- **...**` list items,
continuation lines indented two or more spaces, LF line endings, no headings.

A fragment already on main is another PR's pending entry: self-ci fails a PR
that modifies, renames or deletes it without folding it. A fragment whose
number is wrong still folds correctly, so leave it. The one exception is a
repair of a fragment that fails the rules (pushed to main directly, or valid
under an older rule), which no PR could otherwise pass:

- **A name that fails the naming rule:** rename it to a valid name, with the
  same text.
- **Contents that fail the rules** (.github#338): edit it in place to valid
  text. If its name fails the naming rule too, delete it and add a validly
  named fragment with valid text and the same issue number. The new
  fragment must carry the old entry, not the PR's own: the check can't tell
  them apart. A name with no issue number (or 0) ties to nothing, so an
  admin fixes that one on main. A validly named fragment can't be repaired
  by renaming: two PRs that delete one file merge without a conflict, so a
  stale fold PR could land its entry twice.
- **A link or directory**: an admin replaces it with a regular file on main.
  No PR can repair it.

Two PRs that repair one fragment under different new names can both pass
and merge, and the fold keeps both, so the entry is listed twice. Check for
an open repair first. The same holds for a fold PR opened before the rule
change that broke the fragment: it folds the old file while a repair keeps
its entry pending. After a rule change, re-run the checks of open fold PRs;
the fold then fails on the old fragment.

**Corrections.** Entries are never edited in place, whether pending or
already in `CHANGELOG.md`. To correct one, add a new fragment that says what
was wrong, for example `333-fix-309-entry.md` holding
`- **Correction to the .github#309 entry:** ...`. That is the only way to
change an entry; self-ci has no label or skip switch for it.

To fold, run `node scripts/changelog-fold.mjs` on a branch from main and
open a "fold changelog" PR with its output unchanged and nothing else in
`changelog.d/` (a fold PR adds no fragments). It puts every fragment
under `## Unreleased`, highest issue number first (by number, not merge
order), above the entries already there, and deletes the fragments. Fold
whenever wanted, for example before a `v1.x.y` tag; `self-release` neither
folds nor commits.
