# Asset repos

The standard for brand asset repos (`leasemate-assets`, `poc-inkads-assets`,
and every new `<product>-assets`): SVG masters, favicons, OG images and fonts,
delivered as a GitHub Pages catalog and an npm package (.github#112; Pato,
20 Dec 2026 AEDT: "a standard to replicate and follow singleton conventions").

## Repo shape

| Path | What |
| --- | --- |
| `package.json` | public `@singleton-sd/<product>-assets`, `packageManager` pnpm, scripts `validate`, `test`, `build`; `files` lists what ships on npm (normally `dist`, the sources and `BRAND.md`) |
| `.nvmrc` | Node major for `setup-pnpm-node` |
| `pnpm-lock.yaml` | committed; CI installs with `--frozen-lockfile` |
| `svg/`, `png/`, `fonts/`, `src/`, `config/` | sources |
| `scripts/build.mjs` | writes the catalog to `dist/` |
| `CHANGELOG.md` | written by `release-version.yml` (do not edit released sections) |
| `.github/workflows/release.yml` | the caller below |
| `.github/workflows/ci.yml` | pull requests: `assets-build.yml` |
| `.github/workflows/commitlint.yml` | pull requests, including `edited`: `commitlint.yml` alone ([release.md](release.md#commit-types), .github#254) |
| `.husky/commit-msg` | `commitlint --edit "$1"` ([release.md](release.md#commit-types)) |

No release tool of its own (release-it, changesets, a `release` key in
`package.json`): `release-version.yml` owns versioning and refuses a caller
semantic-release config.

## Release

One workflow run per merge to `main`:

1. `assets-build.yml` (the `assets-publish.yml` build job alone) builds and
   tests the merged commit (validate, test, build, pack, verify). If that fails, nothing is
   tagged (.github#196).
2. `release-version.yml` decides the version from the commit types (fix/perf:
   patch, feat: minor; majors only from a closed `vX.Y.Z` milestone or
   `release_type: major`) and pushes `chore(release): vX.Y.Z [skip ci]`,
   the `vX.Y.Z` tag and the GitHub Release ([release.md](release.md)). It
   gets the built commit as `source_sha` and releases only that commit (or
   that commit plus release commits this workflow pushed meanwhile). When
   `main` has moved on since the build, a push run releases nothing (with a
   warning) and the run for the newer commit builds and releases it (the
   workflow-level `concurrency` keeps the newest waiting run and cancels
   older waiting ones); a commit
   that starts no run (`[skip ci]`) waits for the next merge or a manual run.
   A closed milestone or a manual `release_type` run fails instead, so it is
   not lost: re-close the milestone or start a new manual run (a re-run keeps
   the old commit and fails again). Re-closing a milestone whose version is
   already tagged stays a no-op (.github#215). The same applies when a later merge
   cancels a milestone or manual run that was still waiting. A closed
   planning milestone (title not starting with `v<digit>`) runs in a group of
   its own and releases nothing, so it stays out of the queue (.github#219).
   Name planning milestones so they start with neither `V<digit>` nor
   whitespace: GitHub's `startsWith` ignores case and doesn't trim, so the
   group queues `V2 roadmap` and ` Visual polish` (which release nothing)
   and runs a tab before `v1.2.0` outside the queue. release-version warns
   when a title lands on the wrong side (.github#328, .github#307).
   Re-running failed jobs still joins the queue: it can cancel a waiting push
   run, or be cancelled itself. Re-run only when no Release run is waiting,
   and check that the re-run attempt completed.
   Keep one Release workflow, and one package, per repository: two workflows
   in one group cancel each other's waiting run, and docs/release.md's caller
   uses the same group ([one Release workflow per
   repository](release.md#one-release-workflow-per-repository), .github#302).
3. When it released, `assets-publish.yml` builds that tag once and publishes it:
   - **npm** (public repos only, on `ubuntu-latest`; .github#270): the
     tarball, with Trusted Publishing (`--provenance`, no token),
     from a job in the repo's `npm` environment (limited to `main`, see
     [setup](#one-time-setup-per-repo)), one
     publish per repository at a time (`queue: max`); a version older
     than `latest` goes out under the `backport` dist-tag. A `latest` that
     is not a plain X.Y.Z (a pre-release such as `1.0.0-rc.1`, or a version
     from before the shared pipeline) is not compared: the release publishes
     as normal, becomes `latest`, and the job prints a warning naming the old
     `latest` (.github#230). If a newer release should be `latest`, move it
     back by hand: `npm dist-tag add <package>@<version> latest`. npm 11
     still refuses that publish when a higher non-pre-release version is
     already on npm (for example re-running `0.9.0` after `0.10.0`, while
     `latest` is `1.0.0-rc.1`); that run fails with npm's own error, and
     later releases are not affected. A failed registry lookup (anything
     but "no such package yet") still fails;
   - **gh-pages**: the latest catalog at the site root and an immutable copy at
     `releases/<version>/`. Pages runs of one repo wait in a queue
     (`queue: max`), so back-to-back releases all publish their snapshot. A
     version older than the newest snapshot (a re-run after a newer release
     published) adds its snapshot and leaves the root alone (.github#188);
   - **GitHub Release**: `<repo>-<version>.tar.gz` and its `.sha256`.
4. Opt-in, private repos and any public one that also wants it:
   `assets-publish-github-packages.yml` builds the same tag in its own run
   and publishes the tarball to GitHub Packages (`npm.pkg.github.com`) with
   the job's `GITHUB_TOKEN` (.github#270). A private repo never reaches
   npmjs, so this is its only npm registry. For a public repo it checks the
   tarball against the one on npmjs first: both registries must serve the
   same bytes, so a public repo's build must be reproducible (`npm pack`
   fixes file times; a catalog that writes the build date does not). Same rules as npm: already there with the same integrity is
   a no-op, other contents fail, an older version goes out under `backport`.
   See [GitHub Packages](#github-packages).

The publish build after the tag runs the same steps on the release commit
(the built commit plus the version bump and CHANGELOG entry), so it normally
passes; validate or tests that read the version or CHANGELOG can still
differ. If it still fails (a flaky test, a registry outage),
re-run the failed jobs; when the commit itself has to change, the fix ships
as the next version: a pushed tag is never moved or reused.

#### Recovering a partial release

A tag that is pushed but not (fully) published (npm, the snapshot or the
release archive missing) is recovered in one of two ways (.github#188):

- **Re-run failed jobs** on that Release run, while its build artifact exists
  (7 days). npm, the snapshot and the release assets are each a no-op when
  they already hold the same contents, and nothing rolls back to an older
  version: the site root keeps the newer catalog and npm publishes the older
  version under the `backport` dist-tag, leaving `latest` alone. A re-run
  after a newer release is therefore safe. Never use
  **Re-run all jobs**: the release job would plan again. A re-run joins the
  release queue (see step 2), so re-run when no Release run is waiting.
- **Cut a new release** once the artifact is gone or the commit has to
  change: `workflow_dispatch` with `release_type: auto` when `main` has
  `feat`/`fix` commits since the partial tag, `patch` when it has none.

There is no input that republishes an existing tag: a new patch release is the
recovery (Pato dropped per-repo `recover_*` inputs, 20 Dec 2026). The partial
version stays as it is; never move or delete its tag.

Nothing is published between releases: the site root is always the latest
release. A merge that releases nothing (`docs:`, `chore:` only) publishes
nothing.

### Caller

```yaml
name: Release
on:
  push:
    branches: [main]
  milestone:
    types: [closed]
  workflow_dispatch:
    inputs:
      release_type:
        description: "auto: commit types decide; or force patch, minor or major"
        type: choice
        options: [auto, patch, minor, major]
        default: auto
# On the workflow, not the release job: GitHub keeps only the newest waiting
# run (push, milestone or manual), which builds the commit it releases. On
# the release job, a build that finishes later could cancel the tip's waiting
# release. Scoped to the ref, so a manual run from another branch can't
# cancel main's waiting run (.github#196). A closed planning milestone (title
# not v<digit>) releases nothing, so it runs in a group of its own and can't
# cancel a waiting release run or be cancelled by one (.github#219). A title
# with a leading space stays in the queue (release-version trims it); other
# leading whitespace (a tab) can't be tested here, so start release titles
# with v<digit>.
concurrency:
  group: >-
    ${{ github.event_name == 'milestone'
    && !(startsWith(github.event.milestone.title, ' ')
    || startsWith(github.event.milestone.title, 'v0') || startsWith(github.event.milestone.title, 'v1')
    || startsWith(github.event.milestone.title, 'v2') || startsWith(github.event.milestone.title, 'v3')
    || startsWith(github.event.milestone.title, 'v4') || startsWith(github.event.milestone.title, 'v5')
    || startsWith(github.event.milestone.title, 'v6') || startsWith(github.event.milestone.title, 'v7')
    || startsWith(github.event.milestone.title, 'v8') || startsWith(github.event.milestone.title, 'v9'))
    && format('release-noop-{0}', github.run_id)
    || format('release-version-{0}', github.ref) }}
  cancel-in-progress: false
permissions: {}
jobs:
  build:
    permissions:
      contents: read
    uses: singleton-sd/.github/.github/workflows/assets-build.yml@v1
  release:
    needs: build
    permissions:
      contents: read
      id-token: write # push job: Key Vault read of the App key (.github#110)
    uses: singleton-sd/.github/.github/workflows/release-version.yml@v1
    with:
      release_type: ${{ inputs.release_type || '' }}
      source_sha: ${{ needs.build.outputs.source_sha }}
  publish:
    needs: release
    if: needs.release.outputs.released == 'true'
    permissions:
      contents: read
      id-token: write # npm Trusted Publishing (public repos only); pages job: Key Vault read
    uses: singleton-sd/.github/.github/workflows/assets-publish.yml@v1
    with:
      tag: ${{ needs.release.outputs.tag }}
```

#### GitHub Packages

Add this job to the caller for GitHub Packages (.github#270). A separate
workflow, so callers that don't want it never grant `packages: write`:

```yaml
  github-packages:
    needs: [release, publish]
    if: needs.release.outputs.released == 'true'
    permissions:
      contents: read
      packages: write # publish to npm.pkg.github.com with GITHUB_TOKEN
    uses: singleton-sd/.github/.github/workflows/assets-publish-github-packages.yml@v1
    with:
      tag: ${{ needs.release.outputs.tag }}
```

It runs after `publish`, so a public repo's npmjs copy is there to compare
against, and a failed `publish` skips it. It takes `tag`,
`working_directory`, `dist_path`, `runs_on` (the same defaults as
`assets-publish.yml`, its `github-packages` job like `pages` there; GitHub
Packages needs no GitHub-hosted runner), `npm_publish` (pass the same value
as to `assets-publish.yml`) and `dry_run`, and outputs `version` and
`published`. In a public repo with `npm_publish: true` the version must be
on npmjs: npmjs caches package data for up to 5 minutes, so the lookup is
retried for about 6, then the job fails (re-run failed jobs once npm has
it). Re-running its failed jobs is safe: a version already there with the
same contents is a no-op.

Pull requests run the same build with `assets-build.yml` (the build job
alone: no token, nothing published). No job in it asks for `id-token`, so
`contents: read` is enough and fork and Dependabot pull requests start
(.github#195). It goes in `ci.yml`, not in the commitlint workflow: that one
also runs on `edited`, which fires on every description edit:

```yaml
  assets:
    permissions:
      contents: read
    uses: singleton-sd/.github/.github/workflows/assets-build.yml@v1
```

`assets-publish.yml` with `dry_run: true` still works, but GitHub checks the
`npm` and `pages` jobs' `id-token: write` when the run starts, even though
they are skipped: a caller without it, or a pull request that may not hold
it, fails before any job runs, and so does every other job in that
workflow.

### Inputs

| Input | Default | What |
| --- | --- | --- |
| `tag` | `""` | `vX.Y.Z` from release-version; must be its release commit on the default branch and match `package.json` |
| `working_directory` | `.` | package directory |
| `dist_path` | `dist` | built catalog, relative to `working_directory` |
| `npm_publish` | `true` | publish to npmjs.com; public repos only: a private repo never reaches npmjs, whatever this says (.github#270) |
| `pages` | `true` | publish to gh-pages and attach the archive |
| `dry_run` | `false` | build, pack and verify only, on any ref |
| `runs_on` | `""` | runner labels; empty: `[self-hosted, linux, amd64, singleton-home-1]` for private repos, `ubuntu-latest` for public ones (.github#70, .github#120). In a private repo, empty sends the `pages` job to `singleton-token` instead (.github#441). Not the `npm` job: it always runs on `ubuntu-latest`, because npm Trusted Publishing needs a GitHub-hosted runner (.github#270) |

`assets-build.yml` takes `working_directory`, `dist_path` and `runs_on` with
the same defaults, and outputs `version` and `source_sha` (the commit it
built). As defence in depth, a pull request from a fork always builds on
`ubuntu-latest`, whatever `runs_on` says. It does not stop a hostile fork
that edits the caller workflow itself; the real controls are the runner group
not serving public repos and fork pull requests needing approval. A Dependabot pull request is
not a fork: in a private repo it follows the default, the self-hosted runners,
as it does in `app-verify.yml`, and runs the bumped dependency's install
scripts there. To keep it off them, pass
`runs_on: ${{ (github.event.pull_request.user.login == 'dependabot[bot]' || github.actor == 'dependabot[bot]') && '["ubuntu-latest"]' || '' }}`
(the pull request's author, which stays Dependabot when a maintainer pushes to
its branch, or the actor on a push run with no pull request). A workflow run that calls it more
than once (two asset packages) sets a different `artifact_suffix` on each
call, because artifact names must be unique within a run.

### Safety

- `build` (`contents: read`) is the only job that runs caller or npm code.
  Its steps live in `actions/assets-build`, which `assets-build.yml` runs
  too, so the PR check builds exactly what a release builds.
  It uploads one artifact: the npm tarball, `site/` (the catalog), the
  archive and its checksum.
- `npm` and `pages` hold `id-token: write`, check out only this repository's
  tooling, install nothing and verify the artifact (`scripts/assets-publish.mjs
  verify`: exact file list, tarball `package.json` name and version, every
  entry of the tarball, no top-level `tag`, `dist` or `deprecated` in its
  `package.json` (npm would use them whatever its flags say, .github#464), a
  `publishConfig` with only `registry` (npmjs or GitHub Packages), `access`,
  `provenance`, `directory`, `executableFiles` or `linkDirectory`,
  archive checksum) before using it.
- `npm` publishes with `--ignore-scripts` and refuses an auth `.npmrc`. A
  version already on npm with the same integrity is a no-op; with other
  contents it fails.
- `npm` runs only when the event says the caller repo is public
  (`github.event.repository.private` is `false`), never by an input: a
  private repo, or an event with no visibility, never reaches npmjs (Pato,
  27 Dec 2026, .github#270). It always runs on `ubuntu-latest`: npm Trusted
  Publishing and `--provenance` support only cloud-hosted runners
  ([npm docs](https://docs.npmjs.com/trusted-publishers)).
- `assets-publish-github-packages.yml` follows the same split: its `build`
  (`contents: read`) runs the caller's code and refuses a tag that is not
  release-version's commit on the default branch; `github-packages`
  (`contents: read`, `packages: write`, no `id-token`) installs nothing,
  verifies the artifact, refuses a name outside `@singleton-sd/` or a
  `publishConfig` that points anywhere but GitHub Packages, and publishes
  with `--ignore-scripts`. A public repo's tarball must match npmjs's
  `dist.integrity` when npmjs has the version; a build that isn't
  reproducible fails there and ships as a new version once it is.
- `pages` mints the singleton-release App token with `actions/release-app-token`
  (Key Vault over main-only OIDC). `releases/<version>/` is immutable: an
  identical rebuild is a no-op, different contents fail. The catalog may not
  contain a top-level `releases` or `.git`, or symlinks. A `CNAME` it ships
  replaces the root one; without one the existing root `CNAME` is kept.
- `npm` runs in the caller repo's `npm` GitHub environment, limited to the
  default branch (see [One-time setup per repo](#one-time-setup-per-repo);
  singleton-sd/engineering#571 has the per-repo setting). No other job has an
  `environment:`: on `pages` it would change the OIDC subject and the
  main-only Azure credential would refuse it.

## One-time setup per repo

- A `main`-only federated credential for the repo on the release app
  (Server, .github#110). No repository variable: the App ID and vault come
  from App Configuration (.github#275, [release.md](release.md#the-app-key-key-vault-over-main-only-oidc-github110)).
  GitHub's `use_immutable_subject` is on for releasing repositories, so the
  OIDC subject names the owner and repository by numeric ID too:
  `repo:singleton-sd@275041854/<repo>@<repo id>:ref:refs/heads/main`, not
  `repo:singleton-sd/<repo>:ref:refs/heads/main`. Get the ID with
  `gh api repos/singleton-sd/<repo> --jq .id`. Renaming the repository, or
  deleting and re-creating it, breaks the match and needs a new credential
  ([release.md](release.md#the-app-key-key-vault-over-main-only-oidc-github110)).
- **Public repos only** (a private repo never publishes to npmjs,
  .github#270): a GitHub environment named `npm` (**Settings → Environments → New
  environment**), with **Deployment branches and tags** set to **Selected
  branches and tags** and `main` as the only rule. Create it before the first
  release that uses this version of `assets-publish.yml`: when the
  environment is missing, GitHub creates it on the first run with no branch
  limit. `pages` does not wait for `npm`: if the
  environment stops the `npm` job, fix the environment and re-run the failed
  jobs ([Recovering a partial release](#recovering-a-partial-release)).
- **Public repos only:** npm Trusted Publishing for the package on npmjs.com (Pato): **Settings →
  Trusted publishing → GitHub Actions**, organization `singleton-sd`,
  repository `<repo>`, workflow `release.yml`, environment name `npm`. npm
  matches the calling workflow file, not `assets-publish.yml`. Set the
  environment name only after the repo's releases run a version of
  `assets-publish.yml` that has `environment: npm` (the first `v1` release
  after this change; a repo pinned to an older `@v1.x.y` updates its pin
  first); set earlier, npm refuses the publish. A Release run that started
  before then keeps its old revision when re-run, so finish such re-runs
  first or recover with a new release. A new repo that starts on that
  version can set it straight away. Order: the `npm` environment, then that
  release, then the npm setting (singleton-sd/engineering#571).
  - **Allowed actions:** tick `npm publish`. A configuration created after
    3 Sep 2026 allows only `npm stage publish` by default, and
    `assets-publish.yml` runs `npm publish`, so without it npm refuses the
    release ([npm: GitHub Actions](https://docs.npmjs.com/trusted-publishers#for-github-actions)).
  - **First publish within 2 days:** a new configuration must complete its
    first successful publish within 2 days, or it expires and can no longer
    be used or edited: delete it, create a new one and publish within 2 days
    ([npm: configuration expiry](https://docs.npmjs.com/trusted-publishers#trusted-publisher-configuration-expiry)).
    Create it only when a release is ready to run.
- gh-pages served from the `gh-pages` branch root (Settings → Pages).
- A custom domain, if the catalog has one: add it under **Settings → Pages →
  Custom domain** first, and only then create the DNS record. A DNS record
  that points at GitHub Pages before the domain is on the repository lets
  someone else host a site on that host
  ([GitHub: custom domain configuration](https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/managing-a-custom-domain-for-your-github-pages-site#about-custom-domain-configuration)).
  The DNS record is a Server change (a `needs-grok` handoff in
  singleton-sd/engineering), never part of the repo setup PR.
- **With the GitHub Packages job:** nothing before the first release; the
  first publish creates the package, linked to the repo through
  `package.json`'s `repository` and with the repo's visibility. Repos that
  install it from their own workflows need read access on the package
  (**Package settings → Manage Actions access**), and local installs need
  `@singleton-sd:registry=https://npm.pkg.github.com` with a token that has
  `read:packages`.

### Moving a repo that released with bare `X.Y.Z` tags

Repos that used release-it have tags like `0.2.1`. `release-version.yml` reads
the highest bare tag on `main` as the last release when no `vX.Y.Z` tag exists
yet, so the next release continues from it (`v0.2.2` or `v0.3.0`), never
`0.0.1`. The first new tag is `v`-prefixed; the old tags stay. Its notes
and CHANGELOG heading link to `compare/0.2.1...v0.2.2`, from the real bare
tag (.github#191).
