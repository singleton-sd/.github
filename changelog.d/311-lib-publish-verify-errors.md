- **lib-publish-verify: encoded errors, plain tarball names** (.github#311).
  `scripts/lib-publish-verify.mjs` prints a thrown error as one encoded
  `::error::` line and exits 1, instead of Node's raw report: a CR or LF in
  a caller-made manifest (a `version` such as `1.0.0\n::stop-commands::x`)
  could otherwise start a workflow command in the publish job's log. It
  also refuses a tarball name that isn't plain (letters, digits, `.`, `_`,
  `@`, `+`, `-`), because a tab or newline in it would add a column or a row
  to the list the publish loop reads. The tarball is now read in Node
  (gunzip, then ustar and pax headers) instead of with GNU tar, which reads
  some archives differently from npm's node-tar and printed archive text
  raw in its warnings. Only plain files and directories and the pax keys
  pnpm and npm write are accepted. An entry name with a control character,
  a backslash or `##[` is refused, because `npm publish` prints every entry
  name. A manifest that isn't valid JSON is reported with its tarball's name.
