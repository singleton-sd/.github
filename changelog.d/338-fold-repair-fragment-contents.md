- **changelog fold: a PR may repair a pending fragment's contents**
  (.github#338). A fragment on main whose contents fail the rules (a
  direct push, or a rule tightened later) failed `--check` on every PR,
  and no PR could fix it: an edit failed as "modified", and a delete as an
  unfolded delete. `--check-pr` now accepts an in-place edit to valid
  text. When the name is invalid too, it also accepts a delete plus a
  validly named fragment with valid text and the same issue number.
  Edits of valid fragments still fail, and a link or directory fragment
  is left to an admin.
