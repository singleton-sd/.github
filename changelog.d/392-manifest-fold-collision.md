- **lib-publish-verify refuses a second name that is `package/package.json`
  on macOS or Windows** (.github#392, option A). Entry names were compared
  exactly, so `package/PACKAGE.JSON`, `package/package.j\u017fon` (long s),
  `package/pac\u212aage.json` (Kelvin sign) or `package/package.json.` could
  overwrite the checked manifest on install there, and `bin`, `exports` and
  `scripts` would come from a manifest the check never read. Such names are
  now refused (case fold, NFC, HFS+-ignored invisible characters dropped,
  trailing dots and spaces trimmed). Also refused: a `:` in any name (NTFS
  streams, `package.json::$DATA`), an 8.3 short-name segment (`PACKAG~1.JSO`),
  and a segment that is empty, `.` or `..` once trimmed (`x/.. /package.json`). Only collisions with the manifest are
  refused: packages that ship `lib/Foo.js` beside `lib/foo.js` still pass.
