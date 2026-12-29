- **Bump `actions/create-github-app-token` 3.4.0 → 3.5.0 and `azure/login`
  3.1.0 → 3.1.1** (supersedes Dependabot .github#279; lock regenerated with
  `node scripts/lint-contract.mjs --write-lock`). azure/login now passes the
  OIDC federated token to `az login` on standard input instead of the
  command line, so an `az` on a self-hosted runner must forward stdin.
  create-github-app-token's `private-key` is now optional (OIDC fallback),
  but every call here passes `app-id` and no `client-id`, so an empty key
  still fails.
- **self-test `token-write-probe` expects a write token on Dependabot PRs.**
  The job's `permissions:` key raises a Dependabot PR's token, so the probe
  answers 422; it expected 403 and failed every Dependabot run. Only a fork
  PR still expects 403.
