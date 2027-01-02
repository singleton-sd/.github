# .github

Shared GitHub Actions workflows and org workflow templates for Singleton SD
marketing sites (Pages build, deploy, and live smoke checks).

Naming follows ADR-011 (Singleton SD reusable workflow naming).

Callers **must pin `@v1` or an immutable `@v1.x.y`**, never `@main`. Do not follow a branch.
`v1` is the current major.

This repository stores **no secrets**. Callers pass secrets through the
`secrets:` map on `workflow_call`. Public build settings are read from the
**caller's** GitHub repository variables (`vars.*`).

Contract: [`docs/contract.md`](docs/contract.md). Versioning:
[`docs/versioning.md`](docs/versioning.md).

## Pinning

```yaml
jobs:
  build:
    uses: singleton-sd/.github/.github/workflows/pages-build.yml@v1
    permissions:
      contents: read
```

The double `.github` is required: `{owner}/{repo}/.github/workflows/{file}@{ref}`.

| Pin | Meaning |
| --- | --- |
| `@v1` | Floating annotated tag. A successful release moves it, so callers get fixes without changing the pin. |
| `@v1.x.y` | Immutable annotated tag. Pin this to freeze a known workflow revision. |

Releases are cut by [`.github/workflows/self-release.yml`](.github/workflows/self-release.yml) after `self-ci` and `self-test` pass on that `main` commit. The job writes an annotated `v1.x.y` tag first, then force-updates only `refs/tags/v1` with the singleton-release App token (App ID from App Configuration, .github#275; the App key comes from Key Vault over main-only OIDC through [`actions/release-app-token`](actions/release-app-token/action.yml), [docs](docs/release.md#the-app-key-key-vault-over-main-only-oidc-github110)). Patch bumps by default; add a `release:minor` label on the merged PR for a minor bump. A `release:major` label fails the job (a v2 line is out of scope). If the commit already has a `v1.x.y` tag, the version tag is left alone and `v1` is pointed at it when checks passed. The first release on a repo with no `v1.x.y` tags is `v1.0.0`. Manual fallback: dispatch **self-release** on `main` (optional SHA; still requires green checks).

## Index

| Area | Workflow or action | Purpose | Caller permissions | Secrets | Status | Known callers |
| --- | --- | --- | --- | --- | --- | --- |
| pages | [`pages-build.yml`](.github/workflows/pages-build.yml) | Install, format, lint, test, Turnstile check, build, SEO/a11y, write `dist/.nojekyll`, upload artifact | `contents: read` | none | active | org starter `pages-production.yml` |
| pages | [`pages-build-app-config.yml`](.github/workflows/pages-build-app-config.yml) | Same as `pages-build.yml`, then read public prefixes from Azure App Configuration | `contents: read`, `id-token: write` | none | active | leasemate-marketing |
| pages | [`pages-build-app.yml`](.github/workflows/pages-build-app.yml) | React app frontends (ADR-026 D3): GitHub Packages install, App Configuration `PUBLIC_*`, build, app e2e, upload artifact for the Cloudflare Pages deploy; opt-in `functions` compiles only the ADR-033 `/api/bff` proxy Function with pinned wrangler (#66) | `contents: read`, `packages: read`, `id-token: write` | `node_auth_token` (optional) | active (CTO approved 18 Dec 2026, ADR-026 D3) | none yet (planned: `react-app-template`, `leasemate-fe`) |
| pages | [`pages-deploy-app.yml`](.github/workflows/pages-deploy-app.yml) | React app outputs to Cloudflare Pages with pinned wrangler (ADR-026 D4): production on the production branch; callers only build on pull requests and never deploy there, and log in as `ssd-gha-pages-deploy-prod` on `main` only (the default `client_id` must never get the token; [docs](docs/pages.md#app-deploys-pages-deploy-appyml)); token from Key Vault over OIDC after wrangler is installed; static only unless opt-in `functions` (the `/api/bff` proxy only, #66) | `contents: read`, `id-token: write` | none (OIDC, Key Vault) | active (live self-test on throwaway projects, #51) | none yet (planned: `backoffice-fe`) |
| pages | [`pages-deploy.yml`](.github/workflows/pages-deploy.yml) | Download artifact, rewrite `.nojekyll`, mint singleton-release App token, deploy production (`mode: preview` is retired, .github#277; `dry_run` skips the push) | `contents: read`, `actions: read` | `RELEASE_APP_PRIVATE_KEY` (not required when `dry_run: true`) | deprecated (.github#360): use `pages-deploy-production.yml`; removed in the next major (.github#283) | none |
| pages | [`pages-deploy-production.yml`](.github/workflows/pages-deploy-production.yml) | Production deploy to the `gh-pages` root with the App key from Key Vault over main-only OIDC; keeps the preview folder (empty fails before any push, #94); deploys queue per repository (`queue: max`) ([docs](docs/pages.md#production-deploys-pages-deploy-productionyml)) | `contents: read`, `id-token: write` | none (OIDC, Key Vault) | active (dry-run self-test; live deploy waits for a caller) | org starter `pages-production.yml` |
| pages | [`pages-smoke.yml`](.github/workflows/pages-smoke.yml) | Live Pages smoke: HTTP 200, title/root needle, CSS/JS content-types | `contents: read` | none | active | org starter `pages-production.yml` |
| pages | [`pages-visual-deps.yml`](.github/workflows/pages-visual-deps.yml) | For app frontends with private `@singleton-sd` packages: fetch them with the run's `GITHUB_TOKEN` in a job that runs no pull request code, and hand the pnpm store to `pages-visual.yml` (`dependency_store`) ([docs](docs/pages.md#app-frontends-github277)) | `contents: read`, `packages: read` | none | active (self-test) | none yet (react-app-template planned) |
| pages | [`pages-visual-images.yml`](.github/workflows/pages-visual-images.yml) | Desktop and mobile screenshots of the changed pages in a pull request comment, from the report of `pages-visual.yml` ([docs](docs/pages.md#screenshots-pages-visual-imagesyml)) | `contents: write`, `pull-requests: write` (one job, no pull request code) | none | active | none yet (marketing-template#23 planned) |
| self | [`self-ci.yml`](.github/workflows/self-ci.yml) | Required check `self-ci`: actionlint, shellcheck, policy tests, contract lint, zizmor, CHANGELOG fragment checks ([`changelog.d/`](changelog.d/README.md), #309) | n/a (this repo) | none | active | this repository |
| self | [`self-test.yml`](.github/workflows/self-test.yml) | Required check `self-test`: local Pages fixture build, deploy `dry_run`, live smoke | n/a (this repo) | none | active | this repository |
| self | [`self-release.yml`](.github/workflows/self-release.yml) | After those checks pass on `main`, cut annotated `v1.x.y` and move floating `v1` | n/a (this repo) | none (OIDC, Key Vault; `RELEASE_APP_PRIVATE_KEY` accepted and ignored, .github#275) | active | this repository |
| security | [`security-scan.yml`](.github/workflows/security-scan.yml) | actionlint, zizmor, gitleaks, dependency review, caller contract | `contents: read`, `pull-requests: read` | none | active | none yet |
| security | [`actions/azure-oidc-login`](actions/azure-oidc-login/README.md) | Azure login via GitHub OIDC; optional Key Vault read | `id-token: write`, `contents: read` | none (OIDC) | active | none in this repo |
| config | [`actions/app-config-read`](actions/app-config-read/README.md) | Read public App Configuration keys into `GITHUB_ENV` | `id-token: write`, `contents: read` | none (OIDC) | active | leasemate-marketing (`preview.yml` directly, and via pages-build-app-config; that workflow still deploys PR previews, moving off in .github#301) |
| config | [`config-read.yml`](.github/workflows/config-read.yml) | Thin `workflow_call` wrapper; job outputs `count` and `applied` | `id-token: write`, `contents: read` | none (OIDC) | active | none yet |
| config | [`docs/config.md`](docs/config.md) | Labels, tags, `GHA_*` catalog, KV boundary (ADR-010 / ADR-021) | n/a | none | active | pilot: leasemate-marketing tags |
| release | [`release-version.yml`](.github/workflows/release-version.yml) | semantic-release on every merge to the default branch: fix/perf patch, feat minor, majors only from a closed `vX.Y.Z` milestone or `release_type: major`; one `chore(release)` commit, tag and GitHub Release pushed by the singleton-release App ([docs](docs/release.md)) | `contents: read`, `id-token: write` (push job only: Key Vault read of the App key; writes through the App token) | none (OIDC, Key Vault; `RELEASE_APP_PRIVATE_KEY` accepted and ignored, .github#275) | active | none yet (react-app-template, nest-service-template, db-template planned) |
| assets | [`assets-publish.yml`](.github/workflows/assets-publish.yml) | Brand asset repos, after `release-version.yml` released: build the tag once, npm publish with Trusted Publishing (public repos only), gh-pages latest catalog plus immutable `releases/<version>/`, archive on the GitHub Release ([docs](docs/assets.md)) | `contents: read`, `id-token: write` (npm job: Trusted Publishing, in the caller's `npm` environment; pages job: Key Vault read of the App key) | none (OIDC, Key Vault; `RELEASE_APP_PRIVATE_KEY` accepted and ignored, .github#275) | active | none yet (leasemate-assets, poc-inkads-assets planned) |
| assets | [`assets-build.yml`](.github/workflows/assets-build.yml) | Brand asset repos, pull requests and the gated release's `build` job (`source_sha` for `release-version.yml`, .github#196): the `assets-publish.yml` build job alone (validate, test, build, pack, verify); nothing published ([docs](docs/assets.md)) | `contents: read` only (no `id-token`, so fork and Dependabot PRs start) | none | active | none yet (leasemate-assets, poc-inkads-assets planned) |
| assets | [`assets-publish-github-packages.yml`](.github/workflows/assets-publish-github-packages.yml) | Brand asset repos, opt-in after `assets-publish.yml`: build the tag in its own run and publish the tarball to GitHub Packages; private repos' only npm registry, and for public ones the same bytes as npmjs (.github#270, [docs](docs/assets.md#github-packages)) | `contents: read`, `packages: write` (no `id-token`) | none (`GITHUB_TOKEN`) | active | none yet |
| release | [`commitlint.yml`](.github/workflows/commitlint.yml) | Lint every commit a PR adds, and the PR title, against the shared types in `release/commitlint/commitlint.config.mjs`. A repo that lands PRs with merge commits only (the Singleton SD rule), with squash merging off in its settings, sets `squash_merge: false` ([docs](docs/release.md#commit-types)) | `contents: read` | none | active | none yet |
| lib | [`actions/npm-publish`](actions/npm-publish/README.md) | Pack one tarball and `npm publish` with provenance inside the kit's existing `release.yml` job | `id-token: write` | none (OIDC) | active | none yet |
| lib | [`lib-publish.yml`](.github/workflows/lib-publish.yml) | Release `@singleton-sd` libraries to GitHub Packages on push to `main`: one shared version and tag for several packages, semantic-release commit analysis and notes, App-token annotated tag, `GITHUB_TOKEN` recovery record and publish with no install ([docs](docs/lib.md)) | `contents: write`, `packages: write`, `actions: read`, `id-token: write` (tag job only) | none (OIDC, Key Vault; `RELEASE_APP_PRIVATE_KEY` accepted and ignored, .github#275); optional `node_auth_token` | active (pending CTO approval, #26) | none yet (nest-lib, db-lib, tenancy-sdk, `<p>-db` planned) |
| app | [`actions/setup-pnpm-node`](actions/setup-pnpm-node/README.md) | pnpm from `packageManager`, Node from `.nvmrc` (or another version file) or docs default | none | none | active | none yet |
| app | [`app-verify.yml`](.github/workflows/app-verify.yml) | Typecheck, lint, format, build, test; optional Redis and Postgres, `pnpm audit --prod`, arm64 image smoke (no publish) | `contents: read`, `packages: read` | optional `node_auth_token` | active | NestJS services (separate later work) |
| app | [`autofix.yml`](.github/workflows/autofix.yml) | Same-repo PRs: run the caller's lint/format fixers in a read-only job, then apply the checked patch, commit `style: autofix lint and format` and push in a separate job with no caller code; push as the `singleton-autofix` App, which starts the caller's CI, or without its key start that CI with `workflow_dispatch` ([docs](docs/app.md#autofixyml)) | `contents: write`, `actions: write`, `packages: read` (write only in the push job; fix job `contents: read`, `packages: read`) | optional `autofix_app_private_key`, with the variable `AUTOFIX_APP_ID` (a passed `node_auth_token` fails, #56) | active (`dry_run` self-test) | nest-service-template |
| app | [`app-image.yml`](.github/workflows/app-image.yml) | Build one linux/arm64 image to an OCI archive (read tokens only), check arch, revision label and that the read token is in no layer, then push to GHCR by digest in a separate job ([docs](docs/app.md#app-imageyml)) | `contents: read`, `packages: write` | optional `node_auth_token` (BuildKit secret) | active (pending CTO approval, #27) | none yet (nest-service-template planned) |
| app | [`app-image-test.yml`](.github/workflows/app-image-test.yml) | Run the caller's image test script (`test/image.test.sh`) with `IMAGE_TEST_REQUIRED=1` and `NODE_AUTH_TOKEN` (`packages: read`); skip a fork's pull request ([docs](docs/app.md#app-image-testyml)) | `contents: read`, `packages: read` | none (`GITHUB_TOKEN`) | active | none yet (nest-service-template, tenancy-app, backoffice-app, seeder-template planned) |
| app | [`app-template-update.yml`](.github/workflows/app-template-update.yml) | Repos made from `nest-service-template` or `react-app-template`: merge the template's newest release into one pull request, or open one issue when both sides changed the same place; never merges, never pushes to the default branch; skips without the credentials ([docs](docs/template-update.md)) | `contents: read` (no `id-token`) | `source_app_private_key`, `target_app_private_key` (repo secrets copied from Key Vault) | active without credentials (skips); live runs wait for the write App (engineering#956) | none yet (`nest-service-template`, `react-app-template`, `backoffice-app`, `backoffice-fe` planned) |
| deploy | [`actions/deploy-spool`](actions/deploy-spool/README.md) | Deploy by digest through the coolify-1 spool hook: one schema-2 request lists every service (or `kind: db-migrate`), then wait for `deployed` / `migrated` | none (runs on the repo-scoped runner) | none | active, real deploys blocked by engineering#26 (pending CTO approval, #27) | none yet (nest-service-template planned) |
| deploy | [`deploy-services.yml`](.github/workflows/deploy-services.yml) | One shared check of what a repo may deploy: refuse a public repo, check the spool app name, read `deploy/services.json`, return `app` and `services` for `actions/deploy-spool` ([docs](docs/deploy.md#deploy-servicesyml)) | `contents: read` | none | active; callers not moved yet (#529) | none yet (nest-service-template, tenancy-app, backoffice-app, seeder-template planned) |
| db | [`db-deploy-gate.yml`](.github/workflows/db-deploy-gate.yml) | Shared `check` + `ci passed` gate before a `<p>-db` migration: deploy on, repo private, runner labels valid, then wait until `ci.yml` passed on this commit ([docs](docs/db.md#db-deploy-gateyml)) | `actions: read`, `contents: read` | none | active (self-test empty-input path; callers still inline until the engineering rollout) | none yet (`tenancy-db`, `tenancy-control-plane-db`, `db-template` planned) |
| db | [`db-migrate.yml`](.github/workflows/db-migrate.yml) | Send a `<p>-db` migrate image (built by `app-image.yml`, by digest) through the spool hook with `kind: db-migrate` on the repo's own runner; only `migrated` passes; no database credential on the runner ([docs](docs/db.md)) | `contents: read` | none | active in dry run; the hook is installed (engineering#63), the first live run waits for the first `<p>-db` repo (engineering#50) (`db` area opened 18 Dec 2026, #28) | none yet (`leasemate-db`, `tenancy-db`, `db-template` planned) |
| db | [`db-template-sync.yml`](.github/workflows/db-template-sync.yml) | `<p>-db` copies: open a PR that merges the newest `singleton-sd/db-template` release through the pinned `AndreasAugustin/actions-template-sync`, with a read App token on db-template and a write App token on the copy; skips in db-template and without the credentials ([docs](docs/db.md#db-template-syncyml)) | `contents: read` (no `id-token`) | `source_app_private_key`, `target_app_private_key` (repo secrets copied from Key Vault) | active in dry run; live runs wait for the two Apps (engineering#157) and the direct-push audit (db-template#51) | none yet (`<p>-db` copies via db-template#52) |
| infra | — | Shared infra workflows | — | — | not built until two callers exist | — |

Org starters (copied into a new repo from the workflow template picker):

- [`workflow-templates/pages-production.yml`](workflow-templates/pages-production.yml) — production
- [`workflow-templates/pages-visual.yml`](workflow-templates/pages-visual.yml) — visual review and screenshots on each pull request (marketing site or app frontend); no deployed preview (.github#277)

Visual review and the sticky comment: `pages-visual.yml`
([docs/pages.md](docs/pages.md#visual-review-pages-visualyml)). Desktop and
mobile screenshots on the pull request: `pages-visual-images.yml`
([docs/pages.md](docs/pages.md#screenshots-pages-visual-imagesyml)). Extra
Playwright jobs stay in the caller.

## Key Vault access (ADR-012)

Any workflow or action that reads Key Vault must use
[`actions/azure-oidc-login`](actions/azure-oidc-login/README.md) (GitHub
OIDC via `azure/login`). OIDC only: no client secret, log secret names never
values. Ordinary CI runs on the self-hosted org runners in private repos
(the `singleton-home-1` amd64 runners, `singleton-token` for jobs that
hold a token, and `singleton-ci-docker` on coolify-1 for `linux/arm64` image
builds) and on `ubuntu-latest` in public ones, never on the
`singleton-oracle` deploy runners (.github#70, .github#120).

## Inputs and secrets

### `pages-build.yml`

No secrets. Reads `vars.PUBLIC_LEAD_INTAKE_ENABLED`,
`vars.PUBLIC_TURNSTILE_SITE_KEY`, and `vars.PUBLIC_LEADS_API_URL` from the
caller unless overridden. Callers grant `contents: read` only. GitHub
validates nested-job permissions at parse time, so this workflow never
requests `id-token: write`. `app_config: true` fails fast and points at
`pages-build-app-config.yml`.

| Input | Default | Notes |
| --- | --- | --- |
| `node_version` | `24` | |
| `working_directory` | `.` | Site package directory relative to the repository root |
| `dist_path` | `dist` | Relative to `working_directory` |
| `turnstile_policy` | `when-lead-intake-enabled` | `always` requires the public Turnstile site key on every build |
| `preview_base_path` | `""` | Leave empty: deployed pull request previews are retired (.github#277); a value prints a deprecation warning (.github#322) |
| `run_a11y` | `true` | |
| `artifact_name` | `pages-dist` | |
| `browser_test_script` | `""` | Optional package script for the site's browser tests, run against the built site before the upload; a failure fails the build (see [docs/pages.md](docs/pages.md#browser-tests-and-site-outputs)) |
| `public_turnstile_site_key` | `""` | Public site key only |
| `public_lead_intake_enabled` | `""` | |
| `public_leads_api_url` | `""` | |
| `app_config` | `false` | Must stay false. Use `pages-build-app-config.yml` instead. Removed in the next major |
| `app_config_key_prefixes` | `PUBLIC_,NEXT_PUBLIC_` | Unused here; accepted so a mistaken `app_config: true` still fail-fasts. Removed in the next major |

Outputs: `site_url` (canonical URL of the built home page, empty when it has none) and `site_title` (its `<title>`).

### `pages-build-app-config.yml`

Same build as `pages-build.yml`, then reads public prefixes from Azure App
Configuration. Callers pin `@v1` and grant `id-token: write`. The read runs
in a separate `config` job, the only one with `id-token: write`, which runs
no caller code and passes the values to the `build` job (`contents: read`
only; .github#140). Local
`./actions/...` paths resolve against the **caller** workspace, so this
workflow checks out `job.workflow_repository` at `job.workflow_sha` into
`.github-workflows-src` (same pattern as `pages-smoke.yml`). Nested login
is SHA-pinned `azure/login` (recorded in a generated nested-pin block).

Non-empty `public_*` inputs win over App Configuration. Empty inputs
leave the store values.

| Input | Default | Notes |
| --- | --- | --- |
| `node_version` | `24` | |
| `working_directory` | `.` | Site package directory relative to the repository root |
| `dist_path` | `dist` | Relative to `working_directory` |
| `turnstile_policy` | `when-lead-intake-enabled` | `always` requires the public Turnstile site key on every build |
| `preview_base_path` | `""` | Leave empty: deployed pull request previews are retired (.github#277); a value prints a deprecation warning (.github#322) |
| `run_a11y` | `true` | |
| `artifact_name` | `pages-dist` | |
| `browser_test_script` | `""` | Optional package script for the site's browser tests, run against the built site before the upload; a failure fails the build (see [docs/pages.md](docs/pages.md#browser-tests-and-site-outputs)) |
| `public_turnstile_site_key` | `""` | Non-empty values win over App Configuration |
| `public_lead_intake_enabled` | `""` | Non-empty values win over App Configuration |
| `public_leads_api_url` | `""` | Non-empty values win over App Configuration |
| `app_config_key_prefixes` | `PUBLIC_,NEXT_PUBLIC_,GHA_` | Comma-separated prefixes to export. Only `PUBLIC_`, `<NAME>_PUBLIC_` and `GHA_`; any other entry fails before the Azure sign-in (#161) |
| `app_prefix` | `""` | Opt-in ADR-031 app prefix read (#82): `<product>` or `<product>,<repo-or-service>`. Reads unlabeled `<prefix>:*` keys instead of the repo label, strips the prefix, the later prefix wins. See [`docs/config.md`](docs/config.md#app-prefix-read-opt-in) |
| `app_config_snapshot` | `""` | Opt-in (#82): read this App Configuration snapshot instead of live keys. Needs `app_prefix` |
| `app_config_endpoint` | `""` | Opt-in (#186): the App Configuration store to read, the build store or the prod store. The prod store needs `app_prefix`. Empty reads the build store |

Outputs: `site_url` and `site_title`, as for `pages-build.yml`.

```yaml
jobs:
  build:
    uses: singleton-sd/.github/.github/workflows/pages-build-app-config.yml@v1
    permissions:
      contents: read
      id-token: write
```

### `pages-deploy.yml`

Deprecated (.github#360): use `pages-deploy-production.yml`. A `mode: production` run warns, and the file goes in the next major (.github#283).

| Input | Default | Notes |
| --- | --- | --- |
| `mode` | required | `production`. `preview` is retired (.github#277): it still works on `@v1`, with a deprecation warning (.github#322) and goes in the next major (.github#283); do not use it |
| `working_directory` | `.` | Site package directory relative to the repository root |
| `dist_path` | `dist` | Relative to `working_directory` |
| `preview_umbrella` | `pr-preview` | Also used as JamesIves `clean-exclude` so production does not wipe previews. A folder path such as `pr-preview` or `docs/pr-preview`: each segment starts with a letter, digit or `_` and holds only letters, digits, `.`, `_`, `-`. Anything else, empty included, fails before any push (#94). Pass the same value to the production and preview calls, or the production clean deletes the previews |
| `repository` | caller repo name | App token allow-list (name without owner). Only the caller's own name is accepted; a list, `owner/name` or another repository fails before the token is minted (#92) |
| `artifact_name` | `pages-dist` | Skip download when `preview_action` is `remove` |
| `pages_base_url` | `""` | Required when `mode` is `preview`. Callers may resolve `GHA_PAGES_BASE_URL` in their own job and pass it here |
| `preview_action` | `deploy` | `deploy` or `remove` (preview mode only, retired; warns, .github#322) |
| `dry_run` | `false` | Skip minting a token and pushing `gh-pages` |

| Secret | Required | Notes |
| --- | --- | --- |
| `RELEASE_APP_PRIVATE_KEY` | unless `dry_run` | Passed by the caller. App ID is `vars.RELEASE_APP_ID`. The last shared workflow that reads the App key this way (.github#360); the others read it from Key Vault |

The App token is minted as the last setup step and is the only credential
used to push `gh-pages`. Jobs never use `GITHUB_TOKEN` for deploy.

### `security-scan.yml`

No secrets. Callers pin `@v1`. See [`docs/security.md`](docs/security.md).

| Input | Default | Notes |
| --- | --- | --- |
| `working_directory` | `.` | Directory that holds `.github/workflows` |
| `dependency_review` | `auto` | Public `pull_request` only when `auto`; private repos skip |
| `enforce_banned_steps` | `true` | Fail enforced entries in `scripts/banned-steps.json` |
| `fail_on_findings` | `true` | Fail the job on enforced scanner findings |

```yaml
jobs:
  security:
    uses: singleton-sd/.github/.github/workflows/security-scan.yml@v1
    permissions:
      contents: read
      pull-requests: read
```

### `config-read.yml`

No secrets. Callers pin `@v1`. Grant `id-token: write` and `contents: read`
on the caller job. See [`docs/config.md`](docs/config.md).

```yaml
jobs:
  config:
    uses: singleton-sd/.github/.github/workflows/config-read.yml@v1
    permissions:
      contents: read
      id-token: write
```

Same-job env export (so later steps see `PUBLIC_*`) uses
[`actions/app-config-read`](actions/app-config-read/README.md) directly.

### `deploy-services.yml`

No secrets. Callers pin `@v1` and grant `contents: read`. See
[`docs/deploy.md`](docs/deploy.md#deploy-servicesyml). Refuses a public
repository, checks the repository name against the deploy-spool app name
rule, reads `deploy/services.json`, and returns `app` and `services` for
[`actions/deploy-spool`](actions/deploy-spool/README.md). The deploy job
stays in the caller.

| Input | Default | Notes |
| --- | --- | --- |
| `runs_on` | `""` | JSON list of runner labels. Empty: `singleton-home-1` when private, `ubuntu-latest` when public (fails quickly) |
| `working_directory` | `.` | App directory relative to the repository root |
| `services_file` | `deploy/services.json` | Path relative to `working_directory` |
| `dry_run` | `false` | Accepted for the deploy-workflow contract; does not skip the public-repo refusal |

Outputs: `app` (repository name) and `services` (comma-separated).

```yaml
jobs:
  services:
    uses: singleton-sd/.github/.github/workflows/deploy-services.yml@v1
    permissions:
      contents: read
```

### `app-verify.yml`

No required secrets. Optional `node_auth_token` for private
`@singleton-sd/*` packages from GitHub Packages (install step only).
Callers pin `@v1` and grant `contents: read` and `packages: read`.
GitHub validates nested-job permissions at parse time, so
`packages: read` is static on the job (not an expression). See
[`docs/app.md`](docs/app.md).

```yaml
jobs:
  verify:
    uses: singleton-sd/.github/.github/workflows/app-verify.yml@v1
    permissions:
      contents: read
      packages: read
```

### `pages-smoke.yml`

No secrets. The smoke job checks out `${{ job.workflow_repository }}` at
`${{ job.workflow_sha }}` so the script matches the reusable workflow commit
the caller pinned. It does not hard-code `v1`.

| Input | Default | Notes |
| --- | --- | --- |
| `url` | required | Live production URL |
| `expect_title` | `""` | Pass title and/or `expect_root` so a cached Pages 404 cannot pass |
| `expect_root` | `""` | |
| `timeout_ms` | `300000` | Retry budget for CDN propagation |

## Caller shape

Production (`pages.yml`), on `main` only (the release app's federated
credential accepts `main`; see
[docs/pages.md](docs/pages.md#production-deploys-pages-deploy-productionyml)):

```yaml
jobs:
  build:
    uses: singleton-sd/.github/.github/workflows/pages-build.yml@v1
    permissions:
      contents: read
    with:
      turnstile_policy: when-lead-intake-enabled
      artifact_name: pages-dist

  deploy:
    needs: build
    uses: singleton-sd/.github/.github/workflows/pages-deploy-production.yml@v1
    permissions:
      contents: read
      id-token: write # Key Vault read of the App key (.github#110)

  smoke:
    needs: deploy
    if: ${{ needs.deploy.outputs.skipped != 'true' }}
    uses: singleton-sd/.github/.github/workflows/pages-smoke.yml@v1
    permissions:
      contents: read
    with:
      url: https://example.singletonsd.com/
      expect_title: Example
```

Nested site packages pass `working_directory`. Pull requests are not
deployed (.github#277): they run the
[`pages-visual.yml` starter](workflow-templates/pages-visual.yml) instead
([docs/pages.md](docs/pages.md#no-deployed-pull-request-previews)).

## Concurrency in callers

Callers own run-level concurrency (#69; Pato, 19 Dec 2026, 1:04 PM AEDT).
The reusable workflows add no run-level group, because a group inside a
called workflow can cancel or deadlock with the caller's own group. Put this
at the top of a CI caller:

```yaml
concurrency:
  group: ci-yml-${{ github.event_name == 'pull_request' && github.ref || github.sha }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

A new push to a PR cancels that PR's older run. Runs on `main` are keyed by
commit and never cancel, so a release or deploy that waits on them still
runs. Give each workflow its own literal prefix (`ci-yml-`, `security-yml-`,
…): two workflows sharing one group cancel each other. Do not use
`github.workflow` in the group (`lint-contract.mjs` rejects it). Deploy and
release workflows keep their own groups with `cancel-in-progress: false`. Drop a `push: main` trigger when nothing waits
on the main run (no release, deploy or required check depends on it).

## `.nojekyll`

GitHub Pages runs Jekyll over `gh-pages`. Without a root `.nojekyll`, paths
under `/_astro/` 404 as `text/html` and the live page renders unstyled. Both
build and deploy write `dist/.nojekyll` and fail if it is missing. The
artifact upload sets `include-hidden-files: true`.
