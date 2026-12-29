- **lib-publish-verify: a test for every pack-profile rule, and bounded pax
  numbers** (.github#393). Many of the archive-shape rules from .github#311
  could each be deleted with every test still passing, because another rule
  or the cross-reader check backed them up. A table test now reads one
  crafted archive per rule through `profileEntries`, each asserting that
  rule's own message. The cross-reader comparison (entry names, order and
  `package/package.json` bytes) moved into an exported `checkReadersAgree`,
  tested with lists and bytes that differ. A pax `mtime`, `atime`, `ctime` or
  `size` is now refused past 12 integer or 9 fractional digits: GNU tar exits
  2 on a 40-digit time that verify used to accept. A tarball cut short inside
  an entry's data now says so.
