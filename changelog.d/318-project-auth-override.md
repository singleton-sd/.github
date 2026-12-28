- **docs/lib.md: no other registry auth line in the project `.npmrc`**
  (.github#318). Measured on pnpm 9.15.0, 10.33.4, 10.34.0, 11.3.0,
  11.22.0 and 12.31.0: a literal `npm.pkg.github.com` token in the project
  `.npmrc` wins over lib-publish's `RUNNER_TEMP` user config on all six, and
  a line reading an unset variable such as `${NPM_TOKEN}` sends no token on
  11.3.0. The docs say to delete such a line or make it read
  `${NODE_AUTH_TOKEN}`. `scripts/lib-publish-jobs.test.mjs` matches
  `secrets.NODE_AUTH_TOKEN` in any letter case.
