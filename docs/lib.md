# Lib

`lib-publish.yml` releases private `@singleton-sd` libraries to **GitHub
Packages** on every push to `main` (ADR-025; decisions D-ST-2 and D-ST-3).
It stays GitHub Packages only until the Trusted Publishing spike result table
below says otherwise (npmjs-private is issue #29, not now).

## lib-publish.yml

Callers (rule of two, Singleton CTO approval on #26): `nest-lib`/`nest-kit`,
`db-lib`/`kit-db`, `tenancy-sdk`, every `<p>-db` (db-types), `kit-custom-fields`.

### What it does

| Job | Token | Runs |
| --- | --- | --- |
| `plan` | `contents: read`, `packages: read` | Refuse refs other than `main` (unless `dry_run`), plan the version, set it in every listed `package.json` (not committed), `pnpm install --frozen-lockfile`, build, test, `pnpm pack` each package, check every tarball is `@singleton-sd/*@<version>` |
| `tag` | `singleton-release` App token (`contents: write` on this repo only) | Commit `chore(release): vX.Y.Z` touching only the listed `package.json` files, annotated tag, one `git push --atomic`. No install, no package code |
| `record` | `GITHUB_TOKEN` `contents: write` | Create the tag's GitHub Release with the recovery record `lib-publish.json` (#58). Checks out this repository's helper only: no caller checkout, no install, no caller code |
| `publish` | `GITHUB_TOKEN` `packages: write` | Download the tarballs; check (with this repository's helper, never caller code) that they are exactly the planned packages at the planned version and that every entry sits under `package/` with no `.git` in its path, that `package.json` has no top-level `tag`, `dist` or `deprecated` (.github#464) and any `publishConfig` holds only `registry` (GitHub Packages), `access`, `tag`, `provenance`, `directory`, `executableFiles` or `linkDirectory` (the plan job runs the same check before tagging); skip every `name@version` already on the registry; `npm publish --ignore-scripts --registry https://npm.pkg.github.com` the rest. No caller checkout, no install |

No write-capable token exists while `pnpm install` or package code runs
(NFR-03). The tarballs are packed from the source commit with the version
set, which is the same tree the release commit records (the commit changes
only those `package.json` files).

### Versioning

- All listed packages share **one version and one tag** `vX.Y.Z` (D-ST-2).
  They must start at the same `package.json` version.
- Conventional commits since the last tag, classified by semantic-release's
  commit-analyzer (`conventionalcommits` preset, `release/semantic/classify.mjs`,
  .github#101): `fix`/`perf` = patch, `feat` = minor, and a revert that names
  the reverted commit (`This reverts commit <sha>.`, as `git revert` writes)
  = patch. Other types, and a bare `revert:` subject, release nothing. The analyzer is installed in the read-only `plan` job
  from this repo's lockfile with scripts off; it needs the caller's Node to
  be 20.8.1 or later.
- The GitHub Release body holds semantic-release's release notes for the
  commits since the last tag, then the recovery-record line. Tags stay
  annotated, pushed by the `tag` job with the bump commit in one atomic push.
- **Majors are never automatic.** `feat!` or `BREAKING CHANGE` fails the
  plan. After a Pato-approved ticket, run the caller with
  `workflow_dispatch` and `major: true`.
- The first run (no tag yet) publishes the version already in `package.json`.
- `force_release: true` releases a patch when nothing else would (a `<p>-db`
  whose migrations list changed, DBT-11).
- Re-runs are idempotent: an existing tag is never moved; a partial publish
  is finished from the tagged commit; the `chore(release)` push itself plans
  a no-op. A `chore(release)` subject never makes a version past the latest
  tag valid: that still fails the plan.
- A `workflow_dispatch` with `major` or `force_release` on a finished
  release commit is honoured. When the latest tag is still partial, the run
  finishes that tag first and warns that the request was not handled:
  dispatch again once it is green.
- **Recovery record (#41, Pato, engineering#139 B; moved by #58,
  engineering#146 B).** After the tag job pushes a tag, the `record` job
  creates its GitHub Release with the asset `lib-publish.json`: the
  version, the release commit, `working_directory`, and each package's
  name, folder and tarball `integrity` (sha512). It is the only job with
  `contents: write` (`GITHUB_TOKEN`), and it checks out no caller code. The
  plan job only reads releases. If it fails, re-run the failed jobs: the
  tag is kept and a matching record is left alone. `publish` waits for it.
  The Release is made by `github-actions[bot]`, so it starts no `release`
  workflows.
- **Resume an old release.** A partial release older than the 1-day
  artifact, or one whose packages have moved since, is finished with
  `workflow_dispatch` and `resume_tag: vX.Y.Z`. The plan checks out the
  recorded commit and packs only the recorded folders that are still
  missing on the registry; the current `packages` list is not used. Tags
  without a record (released before this change) must be published by hand
  from the tag.
- **A version already on the registry must be this release's tarball (#41,
  decision "verify integrity").** With a record, the registry's
  `dist.integrity` must equal the recorded one. Without one (first release,
  adoption, or a tag from before records existed), the plan packs the
  package and compares, and fails before anything is tagged. Different
  contents fail with "release a new version instead". The publish job
  checks again before it skips anything.

### Inputs

| Input | Default | Notes |
| --- | --- | --- |
| `working_directory` | `.` | Workspace root holding `pnpm-lock.yaml`. Must not start with `-` (write `./-name`) |
| `packages` | `.` | Package folders relative to `working_directory`, one per line or comma separated. No `..`, no absolute paths |
| `build_script` | `build` | Root script run before packing; empty skips |
| `test_script` | `test` | Root script run before packing; empty skips |
| `test_node_auth_token` | `false` | Opt-in (engineering#150): give the `test_script` step `NODE_AUTH_TOKEN` (`node_auth_token`, default `GITHUB_TOKEN`), for a test that builds an image with a private dependency. Off: the test step has no token. Never on a fork's pull request |
| `redis` | `false` | Starts Redis (the image `app-verify.yml` uses, pinned by digest) on `127.0.0.1:6379` and sets `REDIS_URL=redis://127.0.0.1:6379` for the `test_script` step only. Runs only when a release is planned and `test_script` is not empty |
| `docker` | `false` | The `plan` job (which runs `test_script`) needs a Docker engine (Testcontainers). In private repos `plan` then follows `docker_runs_on` (default: the `singleton-home-1` amd64 runners), as with `redis`. `tag`, `record` and `publish` never follow it: they use `runs_on`, or the `singleton-token` runners when that is empty (.github#70, .github#441) |
| `force_release` | `false` | Patch release even without a fix/feat/perf commit |
| `major` | `false` | Only accepted on `workflow_dispatch` |
| `resume_tag` | `""` | `workflow_dispatch` only: finish the release that tag's `lib-publish.json` records (see Versioning). Not with `major` or `force_release` |
| `tag_prefix` | `v` | Keep `v`. Only `self-test` changes it, because this repo has its own `v1.x.y` tags |
| `dry_run` | `false` | Plan, build, test, pack and list the tarballs; nothing pushed. Allowed on any ref |
| `docs_only_skip` | `false` | Opt-in (#142), dry runs only. On a `dry_run` `pull_request` run, a `changes` job (`contents: read`, no caller code) lists what the pull request changes against the base branch ([`scripts/docs-only-changes.sh`](../scripts/docs-only-changes.sh)). If every path is docs (any `*.md` except under `.changeset/` or `__snapshots__/`, or a `.md`, `.txt`, image or `.pdf` file under `docs/` at the repository root, so `docs/package.json` or code there is not docs; renames count as the old and the new path, deletions count), `plan` is skipped, and with it `storybook-build`. A skipped job reports success, so a required `plan` check stays green. `version`, `tag` and `packed` are then empty: guard any step that reads them with `needs.<job>.outputs.docs_only != 'true'`. Any other file, any other event, a release run or any failure of `changes` runs the full plan. Leave it off if the build or tests read Markdown. Output `docs_only`, as in [app.md](app.md) |
| `storybook_pages_project` | `""` | Cloudflare Pages project for the hosted Storybook (see [Storybook on Cloudflare Pages](#storybook-on-cloudflare-pages-github125)). Empty: off, nothing changes. Leave it empty until #173 ships |
| `storybook_script` | `build-storybook` | Root script that builds the static Storybook |
| `storybook_output` | `storybook-static` | Build output folder, relative to `working_directory` |
| `storybook_cloudflare_account_id` | `""` | Cloudflare account id (32 hex characters, not a secret). Required with `storybook_pages_project` |
| `storybook_key_vault_name` | `ssd-global-kv-prod-ae` | Key Vault holding the Cloudflare Pages token |
| `storybook_token_secret_name` | `cloudflare-pages-api-token` | Key Vault secret name of the token |
| `storybook_azure_client_id` | `12e5d608-a6c7-4a4a-8aaf-c068e14daa48` | Entra client id `pages-deploy-app.yml` logs in as to read the token: `ssd-gha-pages-deploy-prod`, the only identity with access to it. Not a secret. Leave the default |

| Secret | Required | Notes |
| --- | --- | --- |
| `RELEASE_APP_PRIVATE_KEY` | no | Deprecated and ignored (.github#275): the App key comes from Key Vault over main-only OIDC (.github#110) and the App ID from App Configuration |
| `node_auth_token` | no | Read token for private `@singleton-sd` dependencies, as `NODE_AUTH_TOKEN` on plan, install and (with `test_node_auth_token: true`) the test step; defaults to `GITHUB_TOKEN` (`packages: read`). Never reaches the plan, install or test step on a fork's pull request (a `dry_run` there), whatever the caller passes (#61). With `test_node_auth_token: true` your tests and their dependencies run with it, so pass a token with `packages: read` only |

Outputs: `version`, `tag`, `packed` (empty / `0` when nothing was released),
`storybook_artifact` and `storybook_url` (empty unless the Storybook was
built / deployed).

The read token reaches pnpm through a user config, not your project
`.npmrc` (.github#318). Each job that installs writes the scope and an
auth line that reads `${NODE_AUTH_TOKEN}` into a file under `RUNNER_TEMP`
and points `NPM_CONFIG_USERCONFIG` at it, so your project `.npmrc` needs
no auth line here (a scope line is fine). Newer pnpm releases ignore
`${VAR}` auth lines in a project `.npmrc` ("Ignored project-level auth
setting"). Measured in December 2026 with a local registry that logs the
Authorization header, and a fresh store, cache and home directory per run:

| pnpm | `${NODE_AUTH_TOKEN}` auth in the project `.npmrc` | The same in the user config |
| --- | --- | --- |
| 9.15.0, 10.33.4, 10.34.0, 10.34.1 | token sent | token sent |
| 10.34.2 to 10.34.10 | ignored, 401 | token sent |
| 11.0.0 | token sent | not read (falls back to registry.npmjs.org) |
| 11.1.0 to 11.5.0 | token sent | token sent |
| 11.6.0, 11.22.0, 11.29.1 | ignored, 401 | token sent |
| 12.31.0 | ignored, 401 | token sent |

Don't pin pnpm 11.0.0: it ignores `NPM_CONFIG_USERCONFIG`, so lib-publish's
installs get no token.

Don't keep another auth line for `npm.pkg.github.com` (`_authToken`,
`_auth`, or `username` with `_password`) in your project `.npmrc`, in
`working_directory` or at its pnpm workspace root (.github#318). Measured
with a registry that accepts only the right token, on pnpm 9.15.0, 10.33.4,
10.34.0, 11.3.0, 11.22.0 and 12.31.0, and npm 10.9.9 and 11.21.3:

pnpm reads both files. Plan release's `npm view` reads the `.npmrc` in npm's
project folder: `working_directory` (the nearest folder with a
`package.json` or `node_modules`), or a parent whose `package.json` lists it
in `workspaces`. npm doesn't read `pnpm-workspace.yaml`.

- A literal `_authToken` (`//npm.pkg.github.com/:_authToken=ghp_...`) wins
  over the user config on all six pnpm versions, and in `npm view`. A stale
  one gets a 401.
- A line that reads a variable lib-publish doesn't set, such as
  `${NPM_TOKEN}`, in npm's project `.npmrc` fails the release on every pnpm
  version: `npm view` sends the text `${NPM_TOKEN}` as the token
  (401). For the install, wherever the line is, 11.3.0 sends no token,
  9.15.0, 10.33.4 and 10.34.0 fall back to the user config, and 11.22.0 and
  12.31.0 ignore the line.
- A literal `_auth`, or `username` with `_password`, wins on 9.15.0, 10.33.4
  and 10.34.0 (a `Basic` 401). 11.3.0, 11.22.0 and 12.31.0 ignore them.

Delete the line. An `_authToken` line can instead read `${NODE_AUTH_TOKEN}`;
an `_auth` or `_password` line can't, because those take a username and
password.

### Caller (`release.yml`)

```yaml
name: Release

on:
  push:
    branches: [main]
  workflow_dispatch:
    inputs:
      major:
        description: Release the next major (Pato-approved ticket only)
        type: boolean
        default: false
      resume_tag:
        description: Finish a recorded release (vX.Y.Z)
        type: string
        default: ""

concurrency:
  group: release-main
  cancel-in-progress: false

permissions: {}

jobs:
  release:
    uses: singleton-sd/.github/.github/workflows/lib-publish.yml@v1
    permissions:
      contents: write
      packages: write
      actions: read
      id-token: write
    with:
      packages: |
        packages/core
        packages/testing
      major: ${{ github.event_name == 'workflow_dispatch' && inputs.major }}
      resume_tag: ${{ github.event_name == 'workflow_dispatch' && inputs.resume_tag || '' }}
```

The caller grants the union of the job permissions (`contents: write` is
used by the `record` job only, `packages: write` by the `publish` job only
and `id-token: write` by the `tag` job only; GitHub checks nested
permissions when the run starts, so a caller missing one fails before any
job runs). The repo needs the `singleton-release` App installed with
a main-only federated credential on the release app (no repository
variable, .github#275) ([docs/release.md](release.md#the-app-key-key-vault-over-main-only-oidc-github110)),
and the App must be allowed to push the release commit to `main`. The `tag`
job (and, only with `storybook_pages_project` set, the `storybook-deploy`
call to `pages-deploy-app.yml`) are the only ones with `id-token: write`;
neither installs caller packages or runs package code.

### Storybook on Cloudflare Pages (.github#125)

Optional, for kits with a hosted Storybook (kit-ui decision D-KIT-3: Cloudflare
Pages behind Cloudflare Access, deployed by this workflow so the kit keeps
one deploy path). Set `storybook_pages_project` and
`storybook_cloudflare_account_id`; two more jobs then run after the four
above.

The deploy goes through [`pages-deploy-app.yml`](pages.md#app-deploys-pages-deploy-appyml),
the one job the handbook allows to run wrangler with the Cloudflare token
(Pato, 23 Dec 2026, engineering#462; .github#173). No job in
`lib-publish.yml` runs wrangler or reads the token. Turning it on in kit-ui
is singleton-sd/kit-ui#130.

| Job | Token | Runs |
| --- | --- | --- |
| `storybook-build` | `contents: read`, `packages: read` | After `publish` succeeded (on every `dry_run`, after `plan`, even when no release is planned, except a fork's pull request, which has no read token for private dependencies; a dry run builds its own commit, or with `resume_tag` that tag's commit): check out the release commit, `pnpm install --frozen-lockfile`, run `storybook_script` with no token, check the output (`index.html` at its root, no `_worker.js`, no symlinks) and upload it |
| `storybook-deploy` | `contents: read`, `id-token: write` (granted to the nested call) | A call to `pages-deploy-app.yml`, which chooses its own runner whatever `runs_on` says and deploys only a project that [`scripts/pages-deploy-app-projects.txt`](../scripts/pages-deploy-app-projects.txt) lists for the repository (#463), with the built Storybook as its one project, on the default branch (the project's production branch), with the release commit as the commit hash. Live only on `push` or `workflow_dispatch` with `github.ref` on the default branch (the job `if:`; `pages-deploy-app.yml` deploys production only for those events, and `storybook-build` fails any other live event so nothing skips silently); on a `dry_run` it calls it with `dry_run: true` (no login, no token, nothing deployed), which fails for any event but `push`, `workflow_dispatch` and `pull_request` (#463). `newest_release_tag` is this release's tag: `pages-deploy-app.yml` checks it ([`scripts/lib-publish-storybook-latest.mjs`](../scripts/lib-publish-storybook-latest.mjs)) before installing wrangler or reading any token, and deploys nothing, with a notice, when a newer release tag exists, so a re-run of an old release never puts its Storybook back in production. One deploy per project at a time (`concurrency`; each dry run has its own group, so it never replaces a pending live deploy or another dry run) |

- **No pull request run ever reads the Cloudflare token** (engineering#434,
  .github#129): the token can edit every Pages project on the account, and a
  branch can change its own workflow. On a pull request the Storybook is
  only built (a `dry_run`), so a broken Storybook shows before the merge.
- **The deploy never undoes a release.** Both jobs run after `publish`. If
  either fails, the run fails with an error that says the packages are
  already published and are not affected; fix the cause and re-run the
  failed jobs (the release jobs are not re-run). One exception: when the
  project is missing from `scripts/pages-deploy-app-projects.txt` (#463), a
  re-run reads the old list, so once `v1` has the line, start a new run. The
  built Storybook is kept for 7 days; after that, start a new run too: with
  every package already on the registry, a dispatched run still builds the
  Storybook for that release commit. The `chore(release)` push the `tag` job
  makes does not (it would deploy the same Storybook twice). The caller must
  have a `resume_tag` dispatch input (the example caller has one); dispatch
  with `resume_tag: vX.Y.Z`. Without that input, a plain dispatch still
  works while the default branch is at the `chore(release)` commit.
- **Push or dispatch on the default branch only.** A non-dry run whose event
  names no default branch (`schedule`), or that releases from a branch other
  than the default one, fails in `storybook-build` instead of skipping the
  deploy.
- **Identity.** `pages-deploy-app.yml` reads the token over OIDC as
  `ssd-gha-pages-deploy-prod` (the `storybook_azure_client_id` default),
  whose federated credentials trust `main` only; `kit-ui`'s is
  engineering#462. The release identity never gets access to the token, and
  no repository variable is read (ADR-012).
- The Pages project's production branch must be the repository's default
  branch, and the project must exist (`--force`: a missing project fails,
  it is never created as a Workers deploy).

First add the repository and its project to
[`scripts/pages-deploy-app-projects.txt`](../scripts/pages-deploy-app-projects.txt)
(#463); a pull request's dry run does not check it. Then the caller sets two
inputs (kit-ui: singleton-sd/kit-ui#130):

```yaml
    with:
      packages: .
      storybook_pages_project: ssd-kit-ui-storybook
      storybook_cloudflare_account_id: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}
```

The calling job already grants `id-token: write` for the `tag` job, which
covers the nested `pages-deploy-app.yml` deploy job; no other permission is
needed. `self-test`'s `lib-publish-storybook-dry-run` runs the nested call
with `dry_run: true` and checks that its `plan` and `deploy` jobs ran.

Kits that publish to npmjs keep their existing `release.yml` filename. That
filename is the registered Trusted Publisher; do not rename it.

## npm-publish composite

Call [`actions/npm-publish`](../actions/npm-publish/README.md) from **inside**
the kit's existing `release.yml` job (pin `@v1`). The action packs one tarball
and publishes with `--provenance` on npmjs. It does not run `npm install`. The
caller builds first.

## Trusted Publishing spike

This spike is **not run in this repository** and must **not** use a throwaway
npm package. It is exercised later on the first CI publish of the public
package `@singleton-sd/analytics-kit`.

How to run it (later, on that kit):

1. Register Trusted Publishing on `@singleton-sd/analytics-kit` against its
   existing `release.yml` filename. Do not rename that file.
2. If `actions/npm-publish` has shipped (`@v1` on this repository), call it
   from inside that `release.yml` job.
3. If it has not shipped, use an inline `npm publish --provenance` step in
   the same `release.yml` file. Do not set `registry-url` on `setup-node`.
4. Record whether npm accepted the publish, using one of: composite in the
   caller's `release.yml` / inline step / neither.

Until that result is recorded, any shared `lib-publish` workflow stays for
GitHub Packages only.

### Result

| Date | Package | Workflow file | Method | npm accepted | Notes |
| --- | --- | --- | --- | --- | --- |
| — | `@singleton-sd/analytics-kit` | `release.yml` | not yet run | — | A later human records the result here. |
