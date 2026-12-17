# Pages

Reusable marketing GitHub Pages pipeline. Callers pin `@v1`.

| Workflow | Role |
| --- | --- |
| [`pages-build.yml`](../.github/workflows/pages-build.yml) | Install, format, lint, test, Turnstile check, build, SEO/a11y, write `dist/.nojekyll`, upload artifact. `contents: read` only. |
| [`pages-build-app-config.yml`](../.github/workflows/pages-build-app-config.yml) | Same as `pages-build.yml`, then read public prefixes from Azure App Configuration (`id-token: write`) |
| [`pages-build-app.yml`](../.github/workflows/pages-build-app.yml) | React app frontends (ADR-026 D3): install with GitHub Packages read, App Configuration `PUBLIC_*`, build, the app's own e2e, upload artifact for the Cloudflare Pages deploy (#32). No marketing checks, no `.nojekyll`. |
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

## App frontends: `pages-build-app.yml`

For private React app repos (`<p>-fe`, `react-app-template`) that ship to
Cloudflare Pages (ADR-026 D3/D4). Marketing sites keep `pages-build.yml` /
`pages-build-app-config.yml` on GitHub Pages.

Two jobs:

1. `config` (`contents: read`, `id-token: write`): reads
   `app_config_key_prefixes` (default `PUBLIC_`) from the build store
   through `actions/app-config-read`. It checks out only this repository's
   helpers, never the caller's code. Skipped when `app_config: false`.
2. `build` (`contents: read`, `packages: read`): checks out the caller,
   applies the values from job 1 (each key checked against the prefixes
   again, and the key count must match what job 1 read, so a dropped job
   output fails), deletes this repository's helpers, fetches dependencies
   with `node_auth_token` or the job's `GITHUB_TOKEN` and `--ignore-scripts`,
   runs the install scripts offline without the token, runs `build_script`,
   installs `playwright_browsers` and runs `e2e_script`, checks (inline) that
   `dist_path` and its symlinks stay inside the workspace, and uploads the
   artifact. The helpers are checked out again by SHA at the end, for
   composite post-steps.

So install scripts, build and e2e never see an OIDC request token or the
package token. Only `PUBLIC_` or `<NAME>_PUBLIC_` prefixes are accepted,
because the values end up in a browser bundle.

| Input | Default | Notes |
| --- | --- | --- |
| `working_directory` | `.` | App package directory, relative to the repository root |
| `dist_path` | `dist` | Build output, relative to `working_directory`; must be a subdirectory |
| `build_script` | `build` | package.json script |
| `e2e_script` | `test:e2e` | package.json script run after the build; empty skips |
| `playwright_browsers` | `chromium` | Space-separated `chromium`/`firefox`/`webkit`; empty skips the install |
| `app_config` | `true` | Read App Configuration; `false` builds with no store values |
| `app_config_key_prefixes` | `PUBLIC_` | Comma-separated; each must end in `PUBLIC_` |
| `artifact_name` | `pages-app-dist` | Also the `artifact_name` output |

Secret `node_auth_token` (optional): pass it through the `secrets:` map only
when `GITHUB_TOKEN` cannot read the packages; never `secrets: inherit`.

Callers grant all three permissions, even with `app_config: false`: GitHub
checks nested-job permissions at parse time.

```yaml
jobs:
  build:
    permissions:
      contents: read
      packages: read
      id-token: write
    uses: singleton-sd/.github/.github/workflows/pages-build-app.yml@v1
    with:
      working_directory: "."
  # deploy: the Cloudflare Pages deploy workflow (#32, name TODO, CTO approval)
```

`self-test.yml` builds [`tests/fixtures/pages-app/`](../tests/fixtures/pages-app/)
with `app_config: false`. Its build and e2e scripts fail if
`NODE_AUTH_TOKEN` or an OIDC request token reaches them.
