- **pages-visual-deps: the token fetch ignores user and global config left on a reused runner** (.github#312).
  `pnpm fetch` now runs with `NPM_CONFIG_USERCONFIG` and `NPM_CONFIG_GLOBALCONFIG` pointed at empty files, and `XDG_CONFIG_HOME` at an empty folder, all in `RUNNER_TEMP`.
  Before, a `~/.npmrc`, the global npmrc or `$XDG_CONFIG_HOME/pnpm/rc` left by an earlier job on a `singleton-home-1` runner could add a registry and an `_authToken=${NODE_AUTH_TOKEN}` line, and the fetch then sent the package token there.
  This was measured with a local registry that logs `Authorization` headers:
  - **pnpm 10.33.4:** a planted `~/.npmrc` got the token; so did a planted `pnpm/rc` with only the two npm settings.
  - **With all three settings:** pnpm 10.33.4 and 11.29.1 sent it nowhere, and both fetched from npmjs.
  Every other spelling of these variables (pnpm 11 takes a lowercase `npm_config_userconfig` over the uppercase one) is dropped first.
  A self-hosted runner that keeps a proxy or CA in `~/.npmrc` must move it to the environment (`HTTPS_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS`).
