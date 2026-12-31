- **Key Vault env names are checked against one allowlist** (.github#440
  step 1, .github#436). `scripts/env-allowlist.json` lists the env names a
  job that holds a write token may set, with what each value must be, plus
  names that always fail. `azure-kv-read.sh` (used by `azure-oidc-login`)
  reads it when it exports secrets to `GITHUB_ENV`. A name marked always
  refused fails. A name that is not listed prints a warning and is still
  exported for one `v1` release, then fails in a later release (Pato, 30 Dec
  2026: warn, then refuse). Callers on `@v1` that see the warning should add
  their name by PR in singleton-sd/.github with the reason. A name marked
  `literal` (such as `GH_REPO`), and an `id` name (such as
  `AZURE_CLIENT_ID`) whose value is not a GUID, warn and then fail in the
  same way (.github#443). A listed name still goes through the tool-options
  check. The script pins the file's sha256, so the list can't change without
  a review of the script. `PREFIX` and `DESTDIR` (npm's global prefix) and
  `SYSTEM_WGETRC` (wget's system rc) now fail both here and in the id-token-jobs check,
  since each makes npm or wget run a program from a downloaded file.
