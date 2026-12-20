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
| `publish` | `GITHUB_TOKEN` `packages: write` | Download the tarballs; check (with this repository's helper, never caller code) that they are exactly the planned packages at the planned version and that every entry sits under `package/` and any `publishConfig` holds only `registry` (GitHub Packages), `access`, `tag`, `provenance`, `directory`, `executableFiles` or `linkDirectory` (the plan job runs the same check before tagging); skip every `name@version` already on the registry; `npm publish --ignore-scripts --registry https://npm.pkg.github.com` the rest. No caller checkout, no install |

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
| `working_directory` | `.` | Workspace root holding `pnpm-lock.yaml` |
| `packages` | `.` | Package folders relative to `working_directory`, one per line or comma separated. No `..`, no absolute paths |
| `build_script` | `build` | Root script run before packing; empty skips |
| `test_script` | `test` | Root script run before packing; empty skips |
| `test_node_auth_token` | `false` | Opt-in (engineering#150): give the `test_script` step `NODE_AUTH_TOKEN` (`node_auth_token`, default `GITHUB_TOKEN`), for a test that builds an image with a private dependency. Off: the test step has no token. Never on a fork's pull request |
| `redis` | `false` | Starts Redis (the image `app-verify.yml` uses, pinned by digest) on `127.0.0.1:6379` and sets `REDIS_URL=redis://127.0.0.1:6379` for the `test_script` step only. Runs only when a release is planned and `test_script` is not empty |
| `docker` | `false` | The `plan` job (which runs `test_script`) needs a Docker engine (Testcontainers). In private repos `plan` then follows `docker_runs_on` (default: the `singleton-home-1` amd64 runners), as with `redis`. `tag`, `record` and `publish` stay on `runs_on` (.github#70, .github#120) |
| `force_release` | `false` | Patch release even without a fix/feat/perf commit |
| `major` | `false` | Only accepted on `workflow_dispatch` |
| `resume_tag` | `""` | `workflow_dispatch` only: finish the release that tag's `lib-publish.json` records (see Versioning). Not with `major` or `force_release` |
| `tag_prefix` | `v` | Keep `v`. Only `self-test` changes it, because this repo has its own `v1.x.y` tags |
| `dry_run` | `false` | Plan, build, test, pack and list the tarballs; nothing pushed. Allowed on any ref |

| Secret | Required | Notes |
| --- | --- | --- |
| `RELEASE_APP_PRIVATE_KEY` | no | Transition fallback only, used when the caller has none of the `AZURE_RELEASE_*` variables; the App key otherwise comes from Key Vault over main-only OIDC (.github#110). App ID comes from the caller's `vars.RELEASE_APP_ID` |
| `node_auth_token` | no | Read token for private `@singleton-sd` dependencies, as `NODE_AUTH_TOKEN` on plan, install and (with `test_node_auth_token: true`) the test step; defaults to `GITHUB_TOKEN` (`packages: read`). Never reaches the plan, install or test step on a fork's pull request (a `dry_run` there), whatever the caller passes (#61). With `test_node_auth_token: true` your tests and their dependencies run with it, so pass a token with `packages: read` only |

Outputs: `version`, `tag`, `packed` (empty / `0` when nothing was released).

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
```

The caller grants the union of the job permissions (`contents: write` is
used by the `record` job only, `packages: write` by the `publish` job only
and `id-token: write` by the `tag` job only; GitHub checks nested
permissions when the run starts, so a caller missing one fails before any
job runs). The repo needs the `singleton-release` App installed with
`vars.RELEASE_APP_ID`, the four `AZURE_RELEASE_*` variables and a main-only
federated credential on the release app ([docs/release.md](release.md#the-app-key-key-vault-over-main-only-oidc-github110)),
and the App must be allowed to push the release commit to `main`. The `tag`
job is the only one with `id-token: write`; it installs nothing and runs no
package code.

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
