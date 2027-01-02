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
  `pages-deploy.yml`, `pages-deploy-production.yml`, `pages-smoke.yml`,
  `pages-visual.yml`, `pages-visual-deps.yml` and `pages-visual-images.yml`. Org starters are
  `pages-production.yml` and `pages-visual.yml`. Reusable security workflow
  is `security-scan.yml`. Reusable config workflow is `config-read.yml`;
  composite is `actions/app-config-read`. Reusable app workflows are
  `app-verify.yml`, `app-image.yml`, `app-image-test.yml` and
  `app-template-update.yml`. Reusable deploy
  workflow is `deploy-services.yml`; composite is `actions/deploy-spool`.
  Reusable db workflow is `db-deploy-gate.yml`. This repo's required checks
  are `self-ci` and `self-test`.
- Never rename a kit's npmjs release workflow file; it is the registered
  Trusted Publisher.
- Do not store secrets in this repository. Callers pass secrets through the
  `secrets:` map on `workflow_call` (currently `autofix_app_private_key`,
  .github#154, and `RELEASE_APP_PRIVATE_KEY`, which goes away once callers
  read the key from Key Vault, .github#110).
- The singleton-release App ID and vault name are read from App Configuration
  (`platform:GHA_RELEASE_*` in the prod store) by `actions/release-app-token`
  (.github#275). Callers pass no release variable; the policy check refuses one.
  The one exception is `pages-deploy.yml`, deprecated (.github#360): on `@v1`
  it still mints from the caller's `vars.RELEASE_APP_ID` and
  `RELEASE_APP_PRIVATE_KEY`, because moving it would need `id-token: write`
  from every caller. Do not copy it; it goes in the next major (.github#283).
- Do not add consumer-repo changes unless that is the PR's stated goal.
  App Configuration reads go through `actions/app-config-read`.
- Any workflow or action that reads Key Vault uses `actions/azure-oidc-login`
  (OIDC), logs secret names only, and never adds `AZURE_CLIENT_SECRET` or
  `AZURE_CREDENTIALS`. The one exception is the singleton-release App key:
  read it only through `actions/release-app-token` (.github#110), which reuses
  the same guard and read scripts but keeps the key out of `GITHUB_ENV`. Do not send CI to the `singleton-oracle` deploy runners.
- In private repos, shared-workflow jobs run on the self-hosted org runners
  (.github#70, .github#120; Pato, 19 and 20 Dec 2026). Jobs that need no
  Docker, and jobs that use Docker only for `services:` or `docker run`
  (Redis, Postgres, Testcontainers) default to the `singleton-home-1` amd64
  runners, `["self-hosted","linux","amd64","singleton-home-1"]` (`runs_on` /
  `docker_runs_on` override). The jobs that hold a token, `TOKEN_JOBS`
  of `scripts/runner-routing.test.sh` default to `["singleton-token"]`, that
  label alone (.github#441, .github#484): never add a step that needs Docker
  to them. A token job that stays elsewhere is in `TOKEN_STAY` there, with
  the reason.
  `linux/arm64` image builds (`app-image.yml`, and the `image-smoke` job of
  `app-verify.yml`, .github#511) stay on `singleton-ci-docker` on
  `coolify-1`: an amd64 runner would need a privileged QEMU container, which
  both hosts refuse. `db-migrate.yml` keeps its required `runs_on`, and
  `pages-deploy-app.yml` ignores the caller's (.github#463: it reads a token
  for every Pages project). Public repos stay on `ubuntu-latest`. This repo
  is public: its own `self-ci`, `self-test` and `self-release` stay on
  GitHub-hosted runners.
- Add a PR's CHANGELOG entry as `changelog.d/<issue>-<slug>.md`
  ([`changelog.d/README.md`](changelog.d/README.md), .github#309), never in
  `CHANGELOG.md`: self-ci fails that unless the PR is a fold.
- Every workflow sets `NODE_DISABLE_COMPILE_CACHE: "1"` and
  `DISABLE_V8_COMPILE_CACHE: "1"` in its top-level `env`, and every step of a
  composite action in its own `env` (.github#453, .github#481):
  `node scripts/check-compile-cache.mjs`.
- Every `pnpm/action-setup` step sets `TMPDIR` to an empty folder in
  `RUNNER_TEMP` (.github#474): `node scripts/check-pnpm-tmpdir.mjs`.
- Do not add community health files or `profile/` without the owner's
  approval; they become org-wide defaults.
