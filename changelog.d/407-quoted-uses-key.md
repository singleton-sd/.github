- **lint-contract reads quoted `uses` keys and values** (.github#407).
  `"uses": owner/repo@sha # vX.Y.Z` and `uses: "owner/repo@sha"` are valid
  YAML and pass actionlint, but the pin collector skipped them. Such a pin
  escaped the SHA-pin rule, and since .github#400 its lock entry was called
  unused. They are now collected like a bare `uses:`, and the self-test
  caller check reads them too. Flow mappings (`{ uses: ... }`) are still not
  read, and the unused-entry message says so.
