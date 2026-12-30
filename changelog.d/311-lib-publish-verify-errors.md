- **lib-publish-verify: encoded errors, plain tarball names** (.github#311).
  `scripts/lib-publish-verify.mjs` prints a thrown error as one encoded
  `::error::` line and exits 1, instead of Node's raw report: a CR or LF in
  a caller-made manifest (a `version` such as `1.0.0\n::stop-commands::x`)
  could otherwise start a workflow command in the publish job's log. It
  also refuses a tarball name that isn't plain (letters, digits, `.`, `_`,
  `@`, `+`, `-`), because a tab or newline in it would add a column or a row
  to the list the publish loop reads. The tarball is now read with npm's
  own bundled tar (from the npm on PATH, which runs `npm publish` next) in
  strict mode, instead of with GNU tar, which reads some archives
  differently and printed archive text raw in its warnings. Because other
  installers use other tar readers, the archive must also have the exact
  shape pnpm pack and npm pack write (POSIX ustar, octal fields, files,
  empty directories and strict pax headers only, no duplicates, nothing
  after the end blocks), and its entries must match npm's tar's. An entry name with a control character,
  a backslash or `##[` is refused, because `npm publish` prints every entry
  name. A manifest that isn't valid JSON is reported with its tarball's name.
  `assets-publish-github-packages.yml` uses the same check on its `npm pack`
  tarball. A tarball made with GNU tar's default format is now refused.
