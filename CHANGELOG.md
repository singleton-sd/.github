# Changelog

Hand-maintained. The `self-release` job does not rewrite or commit this file.

## Unreleased

- Added reusable `app-verify.yml` for NestJS and React/Vite apps
  (typecheck, lint, format, build, test; optional Redis, `pnpm audit
  --prod`, arm64 image smoke that does not publish).
- `actions/app-config-read` logs in with `azure/login` (OIDC) directly
  instead of SHA-pinning `actions/azure-oidc-login`. Nested third-party
  pins are recorded in a generated `# BEGIN generated-nested-pins` block.
- Documented that `pages-build.yml` inputs `app_config` and
  `app_config_key_prefixes` are unused and will be removed in the next
  major. App Configuration builds stay on `pages-build-app-config.yml`.
- `scripts/apply-public-input-overrides.sh` writes `GITHUB_ENV` with a
  random heredoc delimiter so a newline in an input cannot inject extra
  variables.
- Added `actions/app-config-read`, reusable `config-read.yml`, and
  `pages-build-app-config.yml` for public Azure App Configuration reads.
  `pages-build.yml` stays `contents: read` only (existing `@v1` callers need
  no permission change). App Configuration builds call
  `pages-build-app-config.yml` with `id-token: write`. Reusable workflows
  check out this repo at `job.workflow_sha` into `.github-workflows-src`
  because `./actions/...` resolves against the caller workspace.
- Documented the shared workflow contract, area docs, contract lint, `self-test`
  fixture calls, `actions.lock`, and Dependabot.
- Renamed the release workflow to `self-release`.

Releases are annotated `v1.x.y` tags with a floating `v1`. See
[`docs/versioning.md`](docs/versioning.md).
