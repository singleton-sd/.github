- **lib-publish: the read token stays in a user config** (.github#318, step
  3). lib-publish already gives pnpm its token through a `RUNNER_TEMP` user
  config (`NPM_CONFIG_USERCONFIG`). `scripts/lib-publish-jobs.test.mjs` now
  pins that config step (exact text, no `if:`) and lists every step that
  holds the token. It fails if one runs before the config, if any step
  touches an npmrc or auth setting elsewhere, or if a step moves the user
  config or exports the token (including a heredoc). docs/lib.md gives the
  measured table: pnpm 10.34.2 and later on the 10 line, and 11.6.0 and
  later (including 11.22), ignore `${VAR}` auth lines in a project `.npmrc`;
  the user config works on every measured version except 11.0.0, which
  ignores it. Workflows are unchanged.
