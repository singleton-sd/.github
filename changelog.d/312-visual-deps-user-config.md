- **pages-visual-deps: the token fetch, and Set up pnpm, ignore npm and pnpm config left on a reused runner** (.github#312).
  `Set up pnpm` and `pnpm fetch` now run with `NPM_CONFIG_USERCONFIG` and `NPM_CONFIG_GLOBALCONFIG` pointed at empty files and `XDG_CONFIG_HOME` at an empty folder, all in `RUNNER_TEMP`, made by a new "Prepare empty npm config" step.
  Before, files left by an earlier job on a `singleton-home-1` runner could add a registry and an `_authToken=${NODE_AUTH_TOKEN}` line, and the fetch then sent the package token there. They could also point Set up pnpm's `pnpm self-update` at a registry that serves another "pnpm".
  - The files: a `~/.npmrc`, the global npmrc, or `$XDG_CONFIG_HOME/pnpm/` (`rc`, and on pnpm 11 also `auth.ini` and `config.yaml`).
  - Measured with a local registry that logs `Authorization` headers: on pnpm 10.33.4 and 11.29.1 a planted `~/.npmrc` got the token, and pnpm 10 also read a planted `pnpm/rc`.
  The fetch drops every `npm_config_*` and `pnpm_config_*` variable, in any case, except proxy and CA settings.
  - Two of them beat `NPM_CONFIG_USERCONFIG` on pnpm 11: a lowercase `npm_config_userconfig`, and `pnpm_config_npmrc_auth_file`.
  - `pnpm_config__auth` carries credentials.
  The job now fails before `Set up pnpm` when the runner sets any other such variable, except a lowercase `npm_config_store_dir`, the pnpm store folder, which `singleton-ci-docker` sets: `Set up pnpm` points it at an empty folder in `RUNNER_TEMP`, and the fetch drops it and passes `--store-dir`. A self-hosted runner that keeps a proxy or CA in `~/.npmrc` must move it to the environment (`HTTPS_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS`, or `npm_config_https_proxy` and the like).
