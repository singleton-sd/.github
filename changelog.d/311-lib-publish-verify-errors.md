- **lib-publish-verify: encoded errors, plain tarball names** (.github#311).
  `scripts/lib-publish-verify.mjs` prints a thrown error as one encoded
  `::error::` line and exits 1, instead of Node's raw report: a CR or LF in
  a caller-made manifest (a `version` such as `1.0.0\n::stop-commands::x`)
  could otherwise start a workflow command in the publish job's log. It
  also refuses a tarball name that isn't plain (letters, digits, `.`, `_`,
  `@`, `+`, `-`), because a tab or newline in it would add a column or a row
  to the list the publish loop reads. tar's own warnings, which quote
  archive text such as a pax header keyword, are captured instead of
  written raw to the log.
