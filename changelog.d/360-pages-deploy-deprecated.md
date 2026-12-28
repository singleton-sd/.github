- **pages-deploy: deprecated in favour of pages-deploy-production** (.github#360).
  A `mode: production` run now starts with a warning pointing to `pages-deploy-production.yml`, which reads the singleton-release App key from Key Vault over OIDC. `pages-deploy.yml` goes in the next major (.github#283).
  Nothing else changes on `@v1`. `pages-deploy.yml` still mints from the caller's `vars.RELEASE_APP_ID` and `RELEASE_APP_PRIVATE_KEY`, because moving it would need `id-token: write` from every caller.
  AGENTS.md and docs/pages.md record it as the one exception. docs/deploy.md, docs/release.md, docs/config.md and the `inline-github-app-token` note in `scripts/banned-steps.json` no longer describe it as having live callers.
- **The `pages-production.yml` org starter moves to `pages-deploy-production.yml`** (.github#360).
  The deploy job grants `contents: read` and `id-token: write` and passes no secrets map, so new sites start on the Key Vault path. A repository set up from it needs the release app's federated credential for its `main` branch.
  It runs on pushes to `main`. `build` and `deploy` skip a dispatch from another branch. The workflow concurrency group is per commit, with no `queue` key: security-scan's actionlint would fail every repository made from the starter. Deploys still queue per repository in the reusable job.
  Repositories that already copied the starter are unchanged until they update.
