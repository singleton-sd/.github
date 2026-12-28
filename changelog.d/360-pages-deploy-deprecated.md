- **pages-deploy: deprecated in favour of pages-deploy-production** (.github#360).
  A `mode: production` run now starts with a warning pointing to `pages-deploy-production.yml`, which reads the singleton-release App key from Key Vault over OIDC.
  Nothing else changes on `@v1`. `pages-deploy.yml` still mints from the caller's `vars.RELEASE_APP_ID` and `RELEASE_APP_PRIVATE_KEY`, because moving it would need `id-token: write` from every caller.
  AGENTS.md and docs/pages.md record it as the one exception.
  The `pages-production.yml` org starter now calls `pages-deploy-production.yml` (`contents: read` and `id-token: write`, no secrets map) on pushes to `main`, so new sites start on the Key Vault path. A repository set up from it needs the release app's federated credential for its `main` branch. Repositories that already copied the starter are unchanged until they update. It goes in the next major (.github#283).
