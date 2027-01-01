- **Unknown remote actions count as workspace writers** (.github#416). `id-token-jobs` only
  modelled `actions/download-artifact`, `actions/cache` and `actions/checkout`. Any other
  SHA-pinned action is now a write of the whole workspace unless it is on the reviewed
  list (`azure/login`, `actions/setup-node`, `actions/upload-artifact`, `pnpm/action-setup`,
  `actions/create-github-app-token`, `actions/github-script`). `AZURE_CONFIG_DIR` set to
  `$RUNNER_TEMP/NAME` also fails when another write in the job targets that folder, so an
  earlier step cannot fill `cliextensions/` or `config` before `azure/login` or `az`.
