- **lib-publish: refuse a `working_directory` that starts with `-`**
  (.github#368). plan's own `cd "${WORKING_DIRECTORY}"` read `-P`, `-L` or
  `-` as an option and worked in another folder; plan now asks for
  `./<name>`. A test runs plan's real "Validate inputs" step: it writes one
  output line, refuses the leading `-`, and refuses a symlink whose target
  name holds a newline (its resolved path is checked too). The root-checkout
  check in `scripts/python-isolation.test.mjs` now fails closed: any
  `repository:` expression but `job.workflow_repository` counts as the
  caller's (a fork head, `inputs.repo`, `github.repository_owner/<name>`),
  and so does a literal `owner/name` other than `singleton-sd/.github`.
  docs/lib.md's `working_directory` row lists the refusal.
