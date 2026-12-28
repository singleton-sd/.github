- **docs/lib.md: no other registry auth line in the project `.npmrc`**
  (.github#318). Measured on pnpm 9.15.0, 10.33.4, 10.34.0, 11.3.0,
  11.22.0 and 12.31.0 and npm 10.9.9 and 11.21.3: a literal
  `npm.pkg.github.com` token in the project `.npmrc` (in
  `working_directory` or at its pnpm workspace root) wins over lib-publish's
  `RUNNER_TEMP` user config, and a line reading an unset variable such as
  `${NPM_TOKEN}` in npm's project `.npmrc` fails Plan release's
  `npm view` on every version, which sends the text as the token. The docs say to delete such a line (an
  `_authToken` line may read `${NODE_AUTH_TOKEN}` instead). `scripts/lib-publish-jobs.test.mjs` matches
  `secrets.NODE_AUTH_TOKEN` in any letter case.
