- **lib-publish: the read token stays in a user config** (.github#318, step
  3). lib-publish already gives pnpm its token through a `RUNNER_TEMP` user
  config (`NPM_CONFIG_USERCONFIG`). `scripts/lib-publish-jobs.test.mjs` now
  pins that config step (exact text, no `if:`) and lists every step that
  holds `NODE_AUTH_TOKEN`. It fails if one runs before the config, if an
  auth line is written anywhere else, or if a step moves the user config or
  exports the token. docs/lib.md records that pnpm 10.34 and later,
  including 11.22, ignore `${VAR}` auth lines in a project `.npmrc`, and
  that the user config works on pnpm 9.15.0, 10.33.4, 10.34.10, 11.22.0,
  11.29.1 and 12.31.0. Workflows are unchanged.
