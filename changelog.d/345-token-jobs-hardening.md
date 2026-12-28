- **lib-publish tag: working_directory checked against caller/, and taken
  from plan as a relative path** (.github#345). plan outputs the validated
  `working_directory` relative to its workspace (`workspace_relative_path`
  in `scripts/workspace-path.sh`), so an absolute input that names plan's
  runner still works when tag runs on another runner. The output is the
  folder plan's own `cd` lands in. A `working_directory` whose `..` steps
  back over a symlink to a folder outside the workspace (accepted before,
  while plan then ran outside it) now fails in plan. tag resolves it inside
  `caller/` and refuses a path that leaves it, such as a symlink in the
  caller's commit (`out -> ..`): before this, `cd` followed it out of the
  checkout while tag held the write token.
  `scripts/python-isolation.test.mjs` is stricter: a write permission set on
  the workflow or as `write-all` makes a token job; only the exact generated
  nested-pin condition counts as never running; a checkout naming the caller
  by expression counts as the caller's; a path such as `./` or `caller/..`
  counts as the workspace root; and the root-checkout snapshot also hashes
  the jobs an exempt job needs.
