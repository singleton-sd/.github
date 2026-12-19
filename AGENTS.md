# AGENTS.md

Shared GitHub Actions workflows and org workflow templates for Singleton SD marketing sites.

Naming follows ADR-011 (Singleton SD reusable workflow naming).

- Callers must pin reusable workflows at `@v1` (current major) or an immutable
  `@v1.x.y`, never `@main`.
- Do not use `secrets: inherit`. Callers pass secrets through the `secrets:`
  map on `workflow_call`.
- Pin third-party actions by full commit SHA with a `# vX.Y.Z` comment and
  keep [`.github/workflows/actions.lock`](.github/workflows/actions.lock) in
  sync (`node scripts/lint-contract.mjs --write-lock`;
  `gh actions-lock --verify-local`).
- Reusable Pages workflows are `pages-build.yml`, `pages-build-app-config.yml`,
  `pages-deploy.yml`, and `pages-smoke.yml`. Org starters are
  `pages-production.yml` and `pages-preview.yml`. Reusable security workflow
  is `security-scan.yml`. Reusable config workflow is `config-read.yml`;
  composite is `actions/app-config-read`. Reusable app workflow is
  `app-verify.yml`. This repo's required checks are `self-ci` and `self-test`.
- Never rename a kit's npmjs release workflow file; it is the registered
  Trusted Publisher.
- Do not store secrets in this repository. Callers pass secrets through the
  `secrets:` map on `workflow_call` (currently `RELEASE_APP_PRIVATE_KEY`,
  which goes away once callers read the key from Key Vault, .github#110).
- The singleton-release App ID is read from the caller's `vars.RELEASE_APP_ID`.
- Do not add consumer-repo changes unless that is the PR's stated goal.
  App Configuration reads go through `actions/app-config-read`.
- Any workflow or action that reads Key Vault uses `actions/azure-oidc-login`
  (OIDC), logs secret names only, and never adds `AZURE_CLIENT_SECRET` or
  `AZURE_CREDENTIALS`. The one exception is the singleton-release App key:
  read it only through `actions/release-app-token` (.github#110), which reuses
  the same guard and read scripts but keeps the key out of `GITHUB_ENV`. Do not send CI to the `singleton-oracle` deploy runners.
- In private repos, shared-workflow jobs run on the `coolify-1` runners
  (.github#70; Pato, 19 Dec 2026): jobs that need no Docker, write-token jobs
  included, on `singleton-ci` (`runs_on` override); jobs that need Docker
  (`services:`, `docker run`, buildx) on `singleton-ci-docker`
  (`docker_runs_on` override). Public repos stay on `ubuntu-latest`. This repo is public: its own
  `self-ci`, `self-test` and `self-release` stay on GitHub-hosted runners.
- Do not add community health files or `profile/` without the owner's
  approval; they become org-wide defaults.
