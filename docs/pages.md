# Pages

Reusable marketing GitHub Pages pipeline. Callers pin `@v1`.

| Workflow | Role |
| --- | --- |
| [`pages-build.yml`](../.github/workflows/pages-build.yml) | Install, format, lint, test, Turnstile check, build, SEO/a11y, write `dist/.nojekyll`, upload artifact. `contents: read` only. |
| [`pages-build-app-config.yml`](../.github/workflows/pages-build-app-config.yml) | Same as `pages-build.yml`, then read public prefixes from Azure App Configuration (`id-token: write`) |
| [`pages-deploy.yml`](../.github/workflows/pages-deploy.yml) | Download artifact, rewrite `.nojekyll`, mint singleton-release App token, deploy production or preview. `dry_run: true` skips the token and push. |
| [`pages-smoke.yml`](../.github/workflows/pages-smoke.yml) | Check out this reusable workflow's own repo and SHA and run [`scripts/smoke-live.mjs`](../scripts/smoke-live.mjs) against the live URL |

Org starters (copied into a new repo from the workflow template picker):

- [`workflow-templates/pages-production.yml`](../workflow-templates/pages-production.yml)
- [`workflow-templates/pages-preview.yml`](../workflow-templates/pages-preview.yml)

Visual-review, sticky preview comments, and extra Playwright jobs stay in the
caller.

`self-test.yml` calls the Pages workflows through the local `./` path against
[`tests/fixtures/pages-astro/`](../tests/fixtures/pages-astro/) (`pages-deploy`
with `dry_run: true`) and smokes `https://leasemate.singletonsd.com/`.

`pages-build.yml` still accepts `app_config` and `app_config_key_prefixes`
until the next major. `app_config` must stay `false`: `true` fails the
build job (GitHub validates nested-job permissions at parse time, so
that workflow cannot request `id-token: write`). Only
`app_config_key_prefixes` is unused. App Configuration builds use
`pages-build-app-config.yml`. **Removed in the next major.**

See the README for inputs, secrets, and caller shape.
