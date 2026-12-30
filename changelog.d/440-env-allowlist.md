- **Key Vault env names are checked against one allowlist** (.github#440
  step 1, .github#436). `scripts/env-allowlist.json` lists the env names a
  job that holds a write token may set, with what each value must be, plus
  names that always fail. `azure-kv-read.sh` (used by `azure-oidc-login`)
  reads it when it exports secrets to `GITHUB_ENV`. A name marked always
  refused fails. A name that is not listed prints a warning and is still
  exported for one `v1` release, then fails in a later release (Pato, 30 Dec
  2026: warn, then refuse). Callers on `@v1` that see the warning should add
  their name by PR in singleton-sd/.github with the reason, or read the
  secret as a step output. A listed name still goes through the tool-options
  check, a name marked `literal` (such as `GH_REPO`) never comes from Key
  Vault, an `id` name needs a GUID value, and the script pins the file's
  sha256, so a rewritten list fails. `PREFIX` (npm's global prefix) and
  `SYSTEM_WGETRC` (wget's system rc) now fail both here and in the
  id-token-jobs check, since each makes npm or wget run a program from a
  downloaded file.
