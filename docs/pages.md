# Pages

Reusable marketing GitHub Pages pipeline. Callers pin `@v1`.

| Workflow | Role |
| --- | --- |
| [`pages-build.yml`](../.github/workflows/pages-build.yml) | Install, format, lint, test, Turnstile check, build, SEO/a11y, write `dist/.nojekyll`, upload artifact. `contents: read` only. |
| [`pages-build-app-config.yml`](../.github/workflows/pages-build-app-config.yml) | Same as `pages-build.yml`, then read public prefixes from Azure App Configuration (`id-token: write`) |
| [`pages-build-app.yml`](../.github/workflows/pages-build-app.yml) | React app frontends (ADR-026 D3): install with GitHub Packages read, App Configuration `PUBLIC_*`, build, the app's own e2e, upload artifact for the Cloudflare Pages deploy (#32). No marketing checks, no `.nojekyll`. |
| [`pages-deploy-app.yml`](../.github/workflows/pages-deploy-app.yml) | Deploy one or more `pages-build-app.yml` outputs to Cloudflare Pages with pinned wrangler (ADR-026 D4, #32): production on the production branch. Callers only build on pull requests and run this deploy on `main` only: no pull request run deploys ([below](#app-deploys-pages-deploy-appyml)) |
| [`pages-deploy.yml`](../.github/workflows/pages-deploy.yml) | **Deprecated** (.github#360): use `pages-deploy-production.yml`. Download artifact, rewrite `.nojekyll`, mint singleton-release App token from the caller's `vars.RELEASE_APP_ID` and `RELEASE_APP_PRIVATE_KEY`, deploy production; `mode: production` runs warn. Removed in the next major (.github#283). `mode: preview` is retired: it still works on `@v1`, but do not use it ([No deployed previews](#no-deployed-pull-request-previews)). `dry_run: true` skips the token and push. |
| [`pages-deploy-production.yml`](../.github/workflows/pages-deploy-production.yml) | Production deploy with the App key from Key Vault over main-only OIDC (no repo secret). Keeps the preview folder; an empty one fails before any push. Deploys queue per repository. See [below](#production-deploys-pages-deploy-productionyml). |
| [`pages-smoke.yml`](../.github/workflows/pages-smoke.yml) | Check out this reusable workflow's own repo and SHA and run [`scripts/smoke-live.mjs`](../scripts/smoke-live.mjs) against the live URL |

Org starters (copied into a new repo from the workflow template picker):

- [`workflow-templates/pages-production.yml`](../workflow-templates/pages-production.yml)
- [`workflow-templates/pages-visual.yml`](../workflow-templates/pages-visual.yml):
  visual review and screenshots on each pull request, for a marketing site
  or an app frontend

Visual review and the sticky comment are in `pages-visual.yml`, the
screenshots in `pages-visual-images.yml` (see below). Extra Playwright jobs
stay in the caller.

## No deployed pull request previews

No pull request is deployed, for marketing sites or app frontends (Pato,
26 Dec 2026; .github#277; `rules/ci.md`, singleton-sd/engineering#576). A
pull request gets Playwright checks in CI instead: `pages-visual.yml` builds
it and its base and gates on the report, and `pages-visual-images.yml` puts
the desktop and mobile screenshots on the pull request. Neither logs in to a
cloud or gets a deploy key. Start from the
[`pages-visual.yml` starter](../workflow-templates/pages-visual.yml). The
`pages-preview.yml` starter is gone. The `@v1` preview code paths
(`pages-deploy.yml`'s `mode: preview`, `preview_base_path` in the build
workflows, `pages-visual.yml`'s `preview_url`) still work for any `@v1`
caller, but each run prints a deprecation warning that names .github#277
and .github#283 (.github#322). Do not use them. leasemate-marketing's
`preview.yml` still deploys pull request previews through them; moving it to
the starter is .github#301, and the next major removes them (.github#283).
How an app
frontend's production deploy gets the Cloudflare token is
singleton-sd/engineering#577.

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

## Browser tests and site outputs

`pages-build.yml` and `pages-build-app-config.yml` (.github#128):

- **`browser_test_script`** (default `""`, skipped): one package.json script
  name, such as `test:e2e`, that runs the site's own browser tests (lead
  forms) against the built site. It runs after the build, `pnpm
  playwright:install` and the SEO and accessibility checks, with `DIST_PATH`
  and `PREVIEW_BASE_PATH` (the build's base path on preview builds) set, and
  the same `PUBLIC_*` lead-intake values the build had, and before the upload. If it fails, the job fails, no artifact is
  uploaded and the deploy job never starts. The tests must not change the
  built site: any file added, changed or removed under `dist_path` during
  them fails the job, so reports and screenshots go elsewhere. A symlink in
  `dist_path` that leads outside the workspace fails it too, before the tests
  run. Only letters, digits, `:`, `.`,
  `_` and `-` are accepted, starting with a letter or digit; anything else
  fails the job before install. The script serves the built files itself
  (for example `astro preview` from Playwright's `webServer`), and
  `playwright:install` must install the browsers it needs. The OIDC token
  request variables are unset for it (defence in depth only). In
  `pages-build-app-config.yml` the App Configuration read runs in its own
  `config` job, the only job with `id-token: write` (.github#140). Its first
  step refuses any `app_config_key_prefixes` entry other than `PUBLIC_`,
  `<NAME>_PUBLIC_` and `GHA_`, before the Azure sign-in (.github#161). It checks
  out only this repository's helpers, runs no caller code, has no Azure
  session after the read (`actions/app-config-read` signs in to a job-only
  `AZURE_CONFIG_DIR` and out again: `az logout`, `az account clear`, a check
  that `az account show` fails) and hands the
  values to the `build` job as outputs. The `build` job (install, format,
  lint, tests, build, checks and browser tests) has `contents: read` only,
  so caller scripts can neither use an Azure session nor request an OIDC
  token. It writes the values into its environment after checking them
  against `app_config_key_prefixes` and the config job's key count, so a
  value GitHub drops from the outputs fails the build instead of building
  without it. GitHub drops the whole output when a value contains a masked
  string, for example the build identity's client ID, which `azure/login`
  masks (it masks only the client ID, not the tenant or subscription ID):
  keep such values out of the listed prefixes (none of the ADR-021 `GHA_*`
  keys is one). The build then fails with "The config job read N key(s) but
  0 arrived".
  Private repos build on the shared
  `singleton-home-1` runners, so the script must pick a free port (not a
  fixed one such as 4321) and must not reuse a server that is already
  running (`reuseExistingServer: false`): another job's server could
  otherwise answer its tests.
- **Regular files only** (.github#341): before "Upload dist" (or
  pages-build-app's "Upload build output"), any symlink in `dist_path`, even
  one that stays inside the workspace, fails the job, and so does a
  `dist_path` that resolves to the workspace root or to `.git` (for example
  a symlink to `..` or to `.git`). upload-artifact would upload the
  symlink's target, such as the caller's source or `.git`. Copy files into
  the output instead of linking them. `dist_path` may otherwise be a
  symlink inside the workspace.
- **Outputs `site_url` and `site_title`**, read from the built
  `index.html`. `site_url` is the `<link rel="canonical">` href; a missing
  link gives an empty output, and an href that is not an absolute `http(s)`
  origin and path (no `&`, `!`, quotes or other shell characters; see below)
  or is over 2000 characters gives an empty output and a warning (a URL is
  never cut short, since a prefix is another page). `site_title` is the first
  `<title>` read the way `pages-smoke.yml` reads the live page
  (`scripts/smoke-live.mjs`: the same match, the same few entities decoded,
  `&mdash;` and other named entities left as written, surrogate entities
  joined, whitespace collapsed; the title stops before a lone surrogate
  entity, which cannot be written out),
  so it always matches as `expect_title`. A missing or unreadable page gives
  empty outputs, never a failure. `site_url` is the canonical, normally
  the production URL, whatever `preview_base_path` says. Use them for `pages-smoke.yml`, since a
  caller job cannot read a file:

```yaml
jobs:
  build:
    permissions:
      contents: read
    uses: singleton-sd/.github/.github/workflows/pages-build.yml@v1
    with:
      browser_test_script: "test:e2e"
  # ... deploy ...
  smoke:
    needs: [build, deploy]
    permissions:
      contents: read
    uses: singleton-sd/.github/.github/workflows/pages-smoke.yml@v1
    with:
      url: ${{ needs.build.outputs.site_url }}
      expect_title: ${{ needs.build.outputs.site_title }}
```

Both outputs are page content: pass them through `env:`, never inline in
`run:`. `site_url` is an origin and path: a canonical link with quotes,
`$`, `(`, `)`, `;`, `&`, `!`, backticks or spaces gives an empty `site_url`.

`self-test` builds the fixture with a passing script and checks that the
artifact holds no test output and both outputs (`pages-build-check`).
[`scripts/pages-build-site-meta.test.sh`](../scripts/pages-build-site-meta.test.sh)
(`self-ci`) runs both workflows' inline blocks: the name check (shell
characters refused), a passing and a failing fixture script, a script that
writes into `dist` (fails), the outputs
(missing canonical, unsafe or over-long URLs, a title that tries to add an output line,
an unreadable page, titles compared with `smoke-live.mjs`), and the step
order (tests before the upload).

## Visual review: `pages-visual.yml`

`pages-visual.yml` (.github#127) replaces each site's own screenshot,
report, visual-review and comment jobs. Call it from a workflow on
`pull_request` with the types below. The caller job grants `contents: read`,
`actions: read` and `pull-requests: write` (GitHub checks every called job's
permissions up front).

```yaml
on:
  pull_request:
    types: [opened, reopened, synchronize, closed, labeled, unlabeled]

# A new push cancels the older capture. Label runs each get their own group,
# so they never cancel a capture or each other (their visual-review jobs
# already run one at a time, in order).
concurrency:
  group: ${{ contains(fromJSON('["labeled","unlabeled"]'), github.event.action) && format('visual-label-{0}-{1}', github.event.number, github.run_id) || format('visual-{0}', github.event.number) }}
  cancel-in-progress: true

jobs:
  visual:
    permissions:
      contents: read
      actions: read
      pull-requests: write
    uses: singleton-sd/.github/.github/workflows/pages-visual.yml@v1
```

Make **`visual / visual-review`** the required check.
`working_directory` must be a relative path (the base is built from the same
path outside the workspace).

- **Capture** (`opened`, `reopened`, `synchronize`): builds the pull
  request (its merge commit, so only its own changes differ) and its base
  (`base_sha`, default the merge commit's first parent), then runs `visual_script`
  (default `test:visual`) with `VISUAL_BASE_DIR` (the base build's
  `dist_path`, default `dist`, outside the workspace; validated like
  `pages-build.yml`'s `dist_path`), `VISUAL_SKIP_BASE`, `VISUAL_BASE_SHA`,
  `VISUAL_HEAD_SHA` and `VISUAL_BASE_PATH=/`. A base with no site
  `package.json`, or one that fails to build after one install retry, is
  skipped with a note in the comment; with no base compared,
  `visual-review` always needs `visual-accepted`, whatever the script
  reports. The script writes `report_path` (default `test-results/visual`)
  with a `manifest.json` holding `headSha` (from `VISUAL_HEAD_SHA`) and
  `summary.hasDiffs`, `changed`, `new`, `unchanged`, `changedRoutes` and
  `newRoutes`, as the sites' scripts already do. The report is always
  uploaded as the artifact `<report_name>-pr-<number>`. Retargeting a pull
  request to another base branch does not capture again: push, or re-run
  the capture job, so the report compares against the new base.
- **Comment**: one sticky comment (the old one is deleted and a new one
  posted) and a block at the top of the pull request body link the report
  and the run, one of each per `report_name` (and `preview_url`, which is
  deprecated, when a caller still passes it). Not on fork pull
  requests (read-only token).
- **`visual-review`** runs on every event, labels and `closed` included, so
  it is never skipped (a skipped required check counts as passed, #95). It
  passes when the report for the exact head commit has no changed or new
  pages, or when `visual-accepted` is on the pull request **and was added
  after the report it reads was finished uploading**. A new commit, a
  re-run of capture or a reopen makes a new report, so an older acceptance
  no longer counts: remove the label and add it again after reviewing the
  new report (the label is never removed for you, so an acceptance just
  given cannot be lost). Any other label leaves the verdict as it was. Only
  reports uploaded by the same caller workflow, from the same head
  repository, count, and a summary that
  says "no changes" but lists changed or new pages fails. A label run
  reuses the head commit's report (no rebuild) and looks for it for
  `report_wait_seconds` (default 30) only: a label added before the report
  exists never counts, and the capture run's own `visual-review` decides
  once it finishes. Reports are kept 14 days. After that (or once the
  report is no longer listed, or was deleted), a run started by
  another label (or any event that is neither capture nor a change to
  `visual-accepted`) keeps the last `visual-review` verdict for the head
  commit: the conclusion of the newest finished `visual-review` job with the
  same name in another `pull_request` run of the same caller workflow, from
  the same head repository and linked to this pull request only (none, or
  anything but success, fails; fork pull requests, whose runs list no pull
  request, keep the old behaviour and fail). It fails while a capture for
  that head is still running (that run's `visual-review` decides), and with
  `dry_run`, whose gates always finish as success. When the pull request is
  merged (its `closed` event, or a later event for a label other than
  `visual-accepted`, which keeps the #95 rule below), `visual-review` passes
  instead and says so: the commit is already in the base, and its earlier
  verdict could not be found anyway, because GitHub empties `pull_requests`
  on a merged pull request's runs. The state and head are read from the pull
  request, unless the event already says the pull request is merged
  (.github#190): then a failed or stale read cannot turn the check red. A
  merge cannot be undone and a re-run replays the same event, so an event
  from before the merge changes nothing. The same-head check below still
  needs its own read; if that fails too, the lookup decides. A closed, unmerged pull request, or a re-run for
  an older head, goes through the lookup above as before, and fails if it
  finds no verdict, so a pass never stands in for a review. Not while
  another open pull request has the same head commit either, because the
  check is on that commit too; then the last verdict decides as above
  (.github#156). A cancelled gate counts
  as not passed (a cancelled run that removed `visual-accepted` must not
  bring back an older pass). Adding or removing
  `visual-accepted` after expiry always fails until capture runs again (push
  or re-run it), because acceptance is only decided against a live report. Who may add `visual-accepted`: the
  rule recorded on .github#110. The `visual-review` jobs of one pull request
  run one at a time, in order (`queue: max`), each reading the labels when it
  starts.
- **Cleanup** (`closed`): hides the comment and removes the body block,
  unless the pull request was reopened before the job ran (#99). Comment
  and cleanup jobs for one pull request (every `report_name`) run one at a
  time, in order (`queue: max`), and each checks the pull request state
  first.

### App frontends (.github#277)

The same workflow checks a React app frontend, with no cloud login on any
pull request: it never reads App Configuration and never deploys. Two
inputs differ from a marketing site:

- **`build_script`** (default `build`): the package.json script that builds
  the pull request and its base. Pass the same value as
  `pages-build-app.yml`'s `build_script`. Checked like `visual_script`.
- **Private `@singleton-sd` packages**: run
  [`pages-visual-deps.yml`](../.github/workflows/pages-visual-deps.yml)
  first and pass its `artifact_name` output as `dependency_store`. Its one
  job asks for `contents: read` and `packages: read` and uses the run's own
  `GITHUB_TOKEN`, so **the calling job must grant `packages: read`** (a
  called job can only keep or narrow the caller's permissions). It runs no
  pull request code. It checks out only `package.json` (for the pnpm version)
  and `pnpm-lock.yaml` of the pull request and the base. The pnpm that runs
  the fetch is `packageManager`'s, which must be `pnpm@X.Y.Z`, 10.0.0 or
  later, but not 12.0.0 to 12.3.3, whose `pnpm fetch` has no
  `--ignore-scripts` (.github#455). In a private repository use 10.33.4 for
  now: many newer versions, 12 included, don't send the token from this
  job's `.npmrc` (.github#318, versions in [lib.md](lib.md)). A
  `devEngines.packageManager` must name the same pnpm version or be left
  out (.github#332). It copies each
  lockfile alone into an empty folder with its own `.npmrc`, which sends the
  token to `npm.pkg.github.com` only, and runs `pnpm fetch --ignore-scripts
  --ignore-pnpmfile` there as the project and workspace root (.github#343),
  with empty user and global npm config and an empty `XDG_CONFIG_HOME`
  (.github#312). `Set up pnpm`, whose `pnpm self-update` picks the pnpm
  binary, runs with the same empty config. The fetch drops every
  `npm_config_*` and `pnpm_config_*` variable except proxy and CA settings,
  and the job fails before `Set up pnpm` if the runner sets any other one.
  Three names are allowed in this exact spelling, because `Set up pnpm`
  replaces them: `NPM_CONFIG_USERCONFIG`, `NPM_CONFIG_GLOBALCONFIG` and
  `npm_config_store_dir`, the pnpm store folder. `Set up pnpm` points the last
  one at an empty folder, and the fetch drops it and passes `--store-dir`.
  `XDG_CONFIG_HOME` may be set too, and is replaced in the same way. A
  self-hosted runner therefore sets any proxy or CA in its environment
  (`HTTPS_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS`, or
  `npm_config_https_proxy` and the like), not in the runner user's `~/.npmrc`.
  Then it uploads the filled pnpm store as an artifact for seven days (a
  re-run of a failed visual job reuses it), as a tar so executable bits
  survive. `pages-visual.yml` downloads and unpacks it, and both builds run
  `pnpm install --frozen-lockfile --offline` from it. So the `capture` job,
  which runs the pull request's install scripts, build and `visual_script`,
  holds no token at all.
  - What an earlier job left on a reused runner (.github#445, .github#446):
    - `Set up pnpm` and the fetch run with an empty `XDG_CACHE_HOME`, because
      pnpm reads cached package metadata there. An older pnpm (11.5.0)
      followed a changed tarball address; the one the action ships only
      failed.
    - Both run with a `TMPDIR` of their own. `pnpm self-update` tries the new
      pnpm in a folder there, and pnpm searches upward for a project or
      workspace and runs its `.pnpmfile.cjs`. An empty `package.json` and
      `pnpm-workspace.yaml` in that folder stop the search.
    - Both run with an empty `HOME`. npm and pnpm try to load optional
      modules they do not ship, and Node looks for those in
      `~/.node_modules` and `~/.node_libraries` too.
    - In the fetch, git uses `https` only. ssh reads the runner user's
      `~/.ssh/config` whatever `HOME` says, and a `ProxyCommand` there would
      run with the token. So a git dependency over ssh fails here.
    - The whole job runs with `NODE_DISABLE_COMPILE_CACHE=1` and
      `DISABLE_V8_COMPILE_CACHE=1`, because npm, pnpm and Yarn 1 load compiled
      code from folders under `/tmp`.
    - pnpm is set up in `RUNNER_TEMP`, and the job fails if any parent folder
      holds a `package.json`, `package.json5`, `package.yaml`,
      `pnpm-workspace.yaml` or `node_modules`. npm would install from a parent
      that lists the folder as a workspace, pnpm would take the parent as its
      project, and Node loads modules from every parent's `node_modules`.
    - **Not covered**, and the list may not be complete:
      - the runner's tool cache. `Set up Node.js` reuses a Node (with its
        npm) it finds there, and an earlier job that can write to that
        folder can replace it;
      - the runner user's `~/.gitconfig`, which `actions/checkout` copies: a
        `core.hooksPath` left there runs a hook during checkout. So may hooks
        in the `.git` of a reused workspace (.github#312).

      Only an ephemeral runner, or one that is reset between jobs, stops
      all of it.
  - Only `@singleton-sd` from GitHub Packages and public packages from the
    default registry are fetched. Another private scope or registry needs a
    change here.
  - Inputs: `working_directory` (`.` or a plain relative path like
    `apps/web`), `base_sha`, `report_name`, `node_version` and `runs_on`.
    Give the same values as to `pages-visual.yml`. `runs_on` matters most:
    `pnpm fetch` downloads the optional platform packages (esbuild, rollup,
    swc) for the runner it runs on, so both jobs need the same OS and
    architecture. A project's `supportedArchitectures` setting is not
    applied.
  - `package.json` must name `packageManager: pnpm@X.Y.Z` (optionally with a
    `+sha256`/`+sha512` hash). The pull request picks the pnpm that runs
    with the token, so a URL, tarball or git spec is refused, and so is
    anything older than pnpm 10, and 12.0.0 to 12.3.3 (.github#455). The
    fetch flags were tried on pnpm 10, 11 and 12; which versions send the
    token is a separate limit (.github#318).
  - Dependabot pull requests: their `GITHUB_TOKEN` gets the job's
    permissions (.github#399), and `packages: read` is read access, so the
    fetch runs there too. No secret
    is involved. The package must grant the repository read access (the
    package's **Manage Actions access** setting), as for
    `pages-build-app.yml`.
  - A fork's pull request skips the fetch (#61): its lockfile could name
    any private package, and its author can download the run's artifacts.
    `visual` then installs from the registry, which fails if the app needs a
    private package.
  - Private repositories only: in a public one anyone can download the
    store artifact, so there the fetch writes no token into its `.npmrc` at
    all and refuses a lockfile with `@singleton-sd` packages.
  - The lockfile is the one beside the nearest `pnpm-workspace.yaml` (the
    workspace root), otherwise the nearest `pnpm-lock.yaml` in
    `working_directory` or a parent, as `pnpm install` picks it.
  - The `visual` job needs `if: ${{ !cancelled() && needs.deps.result !=
    'failure' }}`: `deps` is skipped on label and close events, and without
    the `if:` that would skip `visual` too, so `visual-review` would never
    re-decide after `visual-accepted`.
  - Without `dependency_store`, installs run from the registry as before.

```yaml
jobs:
  deps:
    permissions:
      contents: read
      packages: read
    uses: singleton-sd/.github/.github/workflows/pages-visual-deps.yml@v1

  visual:
    needs: deps
    # deps is skipped on label and close events (and on a fork's pull
    # request); visual must still run then.
    if: ${{ !cancelled() && needs.deps.result != 'failure' }}
    permissions:
      contents: read
      actions: read
      pull-requests: write
    uses: singleton-sd/.github/.github/workflows/pages-visual.yml@v1
    with:
      build_script: build
      dependency_store: ${{ needs.deps.outputs.artifact_name }}
```

Add the `screenshots` job from [Screenshots](#screenshots-pages-visual-imagesyml)
for the desktop and mobile images. The build sees no store values, so the
app must build without them (as on a `pages-build-app.yml` pull request).
`self-test` runs it on
[`tests/fixtures/pages-visual-app/`](../tests/fixtures/pages-visual-app/)
with `build_script: build:app` through `pages-visual-app-deps`
(`pages-visual-app-dry-run`, `-check` and the two images jobs). Its one
dependency (`is-number`, public) is installed offline from the fetched
store, so the fetch-then-offline path is proven. No private package grants
this repository access, so a GitHub Packages install is not exercised in
self-test. Its build and screenshot scripts fail if `NODE_AUTH_TOKEN`,
`GITHUB_TOKEN`, `GH_TOKEN` or an OIDC request token reaches them.

The report comes from the pull request's own code, so the gate is a review
aid, not a security boundary: code review still covers changes to the
screenshot script. `dry_run: true` captures and decides on any event but
posts nothing, changes no label and outputs `verdict` instead of failing.
`self-test` runs it on
[`tests/fixtures/pages-visual/`](../tests/fixtures/pages-visual/) (one
changed and one unchanged page) and checks the verdict and the manifest
(`pages-visual-dry-run-check`). The gate, the comment and the cleanup are
tested in `scripts/pages-visual.test.mjs`, and the input checks and the
fixture in `scripts/pages-visual-inputs.test.sh` (`self-ci`).

## Screenshots: `pages-visual-images.yml`

`pages-visual-images.yml` (.github#273) shows the desktop and mobile
screenshot of every changed or new page in one pull request comment, which
each push updates. Call it after `pages-visual.yml`, in the same workflow:

```yaml
on:
  pull_request:
    types: [opened, reopened, synchronize, closed]

jobs:
  visual:
    if: github.event.action != 'closed'
    permissions:
      contents: read
      actions: read
      pull-requests: write
    uses: singleton-sd/.github/.github/workflows/pages-visual.yml@v1
    with:
      dry_run: true

  screenshots:
    needs: visual
    # Also on closed, when visual is skipped: that run removes the images.
    if: ${{ !cancelled() && needs.visual.result != 'failure' }}
    permissions:
      contents: write
      pull-requests: write
    uses: singleton-sd/.github/.github/workflows/pages-visual-images.yml@v1
```

`dry_run: true` on `pages-visual.yml` only reports. To keep the
`visual-accepted` gate, start from the caller in
[Visual review](#visual-review-pages-visualyml) instead, with its `types`,
`concurrency` and no `if` on `visual`, and add `screenshots` with
`if: ${{ !cancelled() }}`: the gate fails until the label is added.

- **Report:** `manifest.json` also needs `routes`, a list with one entry for
  each screenshot: `route`, `viewport` (`desktop` and `mobile` are shown),
  `status` (`new`, `changed`, `unchanged` or `removed`) and `prFile`, the
  path of the PNG inside the report. A page is shown when any of its
  screenshots is new, changed or removed, and named as removed when all are.
- **Storage:** the images are one commit with no parent on
  `refs/visual/<report_name>/pr-<number>` in the caller's repository, which
  is why the job needs `contents: write`. It is not a branch: a clone does
  not fetch it and it starts no workflow. Each push replaces it and `closed`
  removes it, with the images in the comment. The edit history of the
  comment keeps the old addresses, and GitHub may go on serving them to
  whoever can read the repository. An image that must be gone needs GitHub
  Support.
- **Merge conflicts:** GitHub starts no workflow for a pull request with a
  merge conflict, so closing one keeps its images. Remove them with
  `gh api -X DELETE
  repos/<owner>/<repo>/git/refs/visual/<report_name>/pr-<number>`.
- **Who sees them:** whoever can read the repository. In a private one they
  load on github.com for a signed-in reader, not in notification emails.
- **Untrusted report:** the job never checks out or runs the pull request.
  It stores regular PNG files inside the report only, up to 10 MB and
  4000 by 20000 pixels each, and 50 MB and 400 million pixels together. It
  makes page addresses safe for markdown. The comment says which screenshot it left out and why.
- **`max_pages`** (default 10, at most 30): the comment names the other
  pages. Before, after and difference stay in the report artifact.
- A pull request from a fork gets no comment: its token is read-only.

`self-test` runs it with `dry_run` on the report of the visual fixture; the
script is tested in `scripts/pages-visual-images.test.mjs` (`self-ci`).

## Production deploys: `pages-deploy-production.yml`

Production deploy for marketing sites whose repository has a `main`-only
federated credential on the release app (.github#126, .github#110). No repository secret is accepted:
the singleton-release App key comes from Key Vault through
[`actions/release-app-token`](../actions/release-app-token/action.yml). It is
a separate file from `pages-deploy.yml` because GitHub checks a reusable
workflow's job permissions against the caller's grant when the run starts:
adding `id-token: write` to `pages-deploy.yml` would stop every `@v1` caller
that grants `contents: read` and `actions: read`. So `pages-deploy.yml` keeps
its repository secret on `@v1`: it is the one shared workflow that still
reads the App key that way. It is deprecated (.github#360), warns on every
`mode: production` run, and goes in the next major (.github#283).

One job (`contents: read`, `id-token: write`) that runs no caller code. It
checks out only this repository's tooling, downloads the built site, then
runs [`scripts/pages-publish-production.sh`](../scripts/pages-publish-production.sh):

1. Checks the preview folder input **before** any token exists. Empty fails
   with nothing pushed, because an empty clean-exclude would delete every PR
   preview (.github#94). It must be one folder name (letters, digits, `.`,
   `_`, `-`; not starting with `.` or `-`).
2. Checks the site: `index.html` at the root, no symlinks, no `.git` or
   `.gitattributes` entry anywhere (one would replace the deploy clone's git
   config while the token is in the environment, the other could rewrite
   file bytes), and no top-level
   folder with the preview folder's name.
3. Refuses any ref but `refs/heads/main` (the credential accepts nothing
   else), mints the token for the caller repository only, by the name in
   `GITHUB_REPOSITORY`, which every event sets (there is no `repository`
   input, .github#92), and requires the key source to be `oidc`.
4. Clones `gh-pages`, replaces everything except the preview folder (and
   `CNAME` and `.github`, unless the site ships its own), writes
   `.nojekyll`, adds every file (a `.gitignore` in the site is ignored),
   checks the preview folder is unchanged, and pushes as the App. The token
   reaches git through the environment, never a command line. Hooks,
   signing, attribute files (filter drivers), askpass and credential helpers
   are forced off, every git call runs with no user config and no templates,
   and the network calls that carry the header run outside any repository
   (not even the workspace's), so a file planted there by an earlier job on a
   shared runner cannot start a program (keep a runner's proxy or CA bundle
   in `/etc/gitconfig` or the proxy environment variables). A push
   rejected because the branch moved (a preview landed first) is retried
   from a fresh clone, up to three times.
5. Production is `main`'s tip. When `main` has moved past this run's commit
   (a newer merge finished building first, or an old deploy was re-run),
   nothing is pushed, so an older commit never replaces a newer site. The
   job stays green, with a notice and a "Not deployed" line in its summary,
   and the output `skipped` is `true`; the run for `main`'s tip deploys, or
   dispatch the caller on `main`.
   So every push to `main` must start the caller's deploy: no `paths:`
   filter on it, and no `[skip ci]` commits that change the site.

**The `pages-publish` queue.** The job's concurrency group is
`pages-publish-<owner>/<repo>` with `cancel-in-progress: false` and
`queue: max`: deploys of one repository run one at a time, in order, and
GitHub keeps up to 100 waiting runs instead of cancelling all but the newest.
Any other workflow that pushes this repository's `gh-pages` should join the
same group. Dry runs use their own group.

| Input | Default | Notes |
| --- | --- | --- |
| `artifact_name` | `pages-dist` | Artifact from `pages-build.yml` or `pages-build-app-config.yml` |
| `preview_umbrella` | `pr-preview` | Preview folder kept at the `gh-pages` root; empty fails |
| `dry_run` | `false` | Checks the inputs and the site on any ref; no Azure login, no token, no push |
| `runs_on` | `""` | Runner labels as JSON; empty picks by repository visibility |

Outputs:
- `key_source` is `oidc` after a deploy.
- `skipped` is `true` when nothing was pushed because `main` has moved past
  this run's commit (.github#159). It is empty after a deploy and on a dry
  run. A caller that smokes the live site for its own commit should do so
  only after a real deploy: not on a dry run (nothing is pushed) and not
  when `skipped` is `true` (a skipped commit never goes live). For example,
  on the smoke job: `if: ${{ !inputs.dry_run && needs.deploy.outputs.skipped != 'true' }}`,
  using whatever decides the caller's `dry_run`.

```yaml
on:
  push:
    branches: [main]
permissions: {}
jobs:
  build:
    permissions:
      contents: read
    uses: singleton-sd/.github/.github/workflows/pages-build.yml@v1
  deploy:
    needs: build
    permissions:
      contents: read
      id-token: write # Key Vault read of the App key (.github#110)
    uses: singleton-sd/.github/.github/workflows/pages-deploy-production.yml@v1
```

No repository variable is needed here: the App ID and vault come from App
Configuration (.github#275; `pages-deploy.yml` still reads
`vars.RELEASE_APP_ID`, see
[release.md](release.md#the-app-key-key-vault-over-main-only-oidc-github110)).
The release app needs a federated credential for the repository
(`repo:singleton-sd@275041854/<repo>@<repo id>:ref:refs/heads/main`).

`self-test` runs it with `dry_run: true` on the fixture site
(`pages-deploy-production-dry-run`). `self-ci` runs
[`scripts/pages-publish-production.test.sh`](../scripts/pages-publish-production.test.sh):
deploys into a local bare repository (previews kept, old pages removed, a
missing `gh-pages` created, an unchanged site not pushed, a rejected push
retried), refusals (empty or unsafe preview folder, symlinks, `.git` or `.gitattributes` entries,
no `index.html`), a site `.gitignore` not dropping files, the token staying
off git command lines that leave `gh-pages` untouched, and the workflow's shape
(no secrets, no `repository` input, the queue, the step order, and
`pages-deploy.yml`'s permissions unchanged).

## App frontends: `pages-build-app.yml`

For private React app repos (`<p>-fe`, `react-app-template`) that ship to
Cloudflare Pages (ADR-026 D3/D4). Marketing sites keep `pages-build.yml` /
`pages-build-app-config.yml` on GitHub Pages.

Two jobs:

1. `config` (`contents: read`, `id-token: write`): reads
   `app_config_key_prefixes` (default `PUBLIC_`) from the build store, or
   from the prod store of a switched app (inputs below), through `actions/app-config-read`. It checks out only this repository's
   helpers, never the caller's code. Runs only for a `push` or
   `workflow_dispatch` on the caller's default branch, and skipped there
   when `app_config: false` (#234).
2. `build` (`contents: read`, `packages: read`): checks out the caller,
   applies the values from job 1 (each key checked against the prefixes
   again, and the key count must match what job 1 read, so a dropped job
   output fails), deletes this repository's helpers, fetches dependencies
   with `node_auth_token` or the job's `GITHUB_TOKEN` (none on a fork's pull
   request, #61: its `.npmrc` could send the token elsewhere) and `--ignore-scripts`,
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
| `app_config` | `true` | Read App Configuration; `false` builds with no store values. Takes effect only for a `push` or `workflow_dispatch` on the default branch: every other run (pull requests, tags, `schedule`, `workflow_run`, other branches) skips the `config` login and builds with no store values, with a warning when `app_config` is `true` (#234). Production deploys (`pages-deploy-app.yml`) run only on the same events, a `push` or `workflow_dispatch` on `main`, so a build with no store values never reaches production; that is why the build warns and does not fail (PR #237). This holds while the default branch is `main` ([below](#default-branch-other-than-main)) |
| `app_config_key_prefixes` | `PUBLIC_` | Comma-separated; each must end in `PUBLIC_` |
| `app_prefix`, `app_config_snapshot`, `app_config_endpoint` | `""` | Opt-in (#202): the app prefixes, the snapshot and the store to read, as in `pages-build-app-config.yml`. Ignored with `app_config: false`. See [`docs/config.md`](config.md#app-prefix-read-opt-in) |
| `artifact_name` | `pages-app-dist` | Also the `artifact_name` output |
| `e2e_report_name`, `e2e_report_paths` | `""` | Opt-in (#512): keep the e2e report as an artifact, also when e2e fails ([below](#keep-the-e2e-report)) |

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
      # App Configuration only for a push or dispatch on main, the same
      # condition as the deploy job: never on a pull request (rules/ci.md).
      app_config: ${{ github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch') }}
  deploy:
    needs: build
    # main only, never on a pull request: no pull request run may get the
    # token (rules/ci.md), and the deploy app trusts refs/heads/main only.
    if: ${{ github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch') }}
    permissions:
      contents: read
      id-token: write
    uses: singleton-sd/.github/.github/workflows/pages-deploy-app.yml@v1
    with:
      client_id: 12e5d608-a6c7-4a4a-8aaf-c068e14daa48 # ssd-gha-pages-deploy-prod
      projects: |
        backoffice-fe=${{ needs.build.outputs.artifact_name }}
```

In this example and the `functions: true` one below, every other event
(`pull_request`, `pull_request_target`, `merge_group`, `schedule` and the
other events on `main`, and pushes or dispatches on any other branch) builds
with `app_config: false`, so with no
store values. A pull request run must never log in (rules/ci.md),
`pull_request_target` included. The workflow itself now applies the same
condition (#234): its `config` job runs only for a `push` or
`workflow_dispatch` on the default branch, even with `app_config: true`, so
no `pull_request`, `pull_request_target`, `pull_request_review`,
`issue_comment`, `workflow_run`, `schedule` or `merge_group` run logs in,
and runs on other branches no longer fail the login (#211). If the caller
repo's App Configuration credential trusts `main`, the events GitHub runs
on the default branch (`pull_request_target`, `issue_comment`,
`workflow_run`, `schedule` and more) may match it (#212); the workflow's
condition keeps them from
logging in, whatever the caller passes. Keep the caller condition anyway:
it says in the caller what the build gets.

Read the [credential rules](#app-deploys-pages-deploy-appyml) before you
copy it: today no caller repo outside this one can use it. Do not copy it
to `kit-ui`: its credential is only for the Storybook deploy that
`lib-publish.yml` makes through `pages-deploy-app.yml` (#173), under
the condition in `rules/ci.md`.

`self-test.yml` builds [`tests/fixtures/pages-app/`](../tests/fixtures/pages-app/)
with no store values: `app_config: true` on its pull requests, where the
`config` job is skipped (#234), and `app_config: false` on `main`. Its build
and e2e scripts fail if
`NODE_AUTH_TOKEN` or an OIDC request token reaches them.

### Keep the e2e report

Set both inputs to keep the Playwright report and screenshots of a run
(.github#512):

```yaml
    with:
      e2e_report_name: e2e-report
      e2e_report_paths: playwright-report test-results
```

- The artifact holds each folder under its own name and is kept for 7 days.
  It is uploaded when e2e passes and when it fails. A failed e2e still fails
  the job, and the build output is then not uploaded.
- **Mocked data only.** Everyone who can read the repo can open the artifact;
  in a public repo that is anyone with a GitHub account. Traces and videos
  record what the page loaded.
- `e2e_report_paths` is a space-separated list of folders inside
  `working_directory`. A folder that e2e did not write gives a warning; if
  none exists, or they hold only hidden files, there is no artifact.
- A symlink or special file in a folder fails the job, and nothing is
  uploaded. Hidden folders are refused, and hidden files are left out.
- `" : < > | * ?` and line breaks in a file or folder name become `_`,
  because an artifact can't hold them.
- If the upload itself fails, the job fails, also after a passed e2e.
- It needs an `e2e_script`. A run that is cancelled or reaches the job's
  30-minute limit keeps no report.
- `e2e_report_name` must differ from `artifact_name`, and from every other
  artifact in the run: a caller that builds twice needs two names.

### Default branch other than `main`

The `config` job follows the caller's default branch
(`github.event.repository.default_branch`), but `pages-deploy-app.yml`
deploys production only from `production_branch`, which stays `main`
because the deploy credential trusts `refs/heads/main` only. In a caller
whose default branch is not `main` the two disagree: a push to `main` skips
the `config` job, so the caller examples in this section would deploy a build with no
store values to production (with only the warning); and a caller that
passes `app_config: true` on every run reads the store on a push to the
default branch but cannot deploy that build. Keep the default branch `main`
in every caller; the only callers, the apps made from `react-app-template`,
keep `main` (the template's own `pages.yml` is guarded off) (.github#238).

## App deploys: `pages-deploy-app.yml`

Deploys `pages-build-app.yml` outputs to Cloudflare Pages (ADR-026 D4 and
its 18 Dec 2026 amendment, #32). One caller run can deploy several Pages
projects: `projects` takes one `<pages-project>=<artifact-name>` per line
(at most 10), deployed as a matrix (`fail-fast: false`).

When it deploys ([`scripts/pages-deploy-app-plan.mjs`](../scripts/pages-deploy-app-plan.mjs)):

| Trigger | Result |
| --- | --- |
| `push` or `workflow_dispatch` on `production_branch` | Production deploy |
| `pull_request` from the same repository | Fails, unless `dry_run` (plans a preview on branch `pr-<number>`). Deployed pull request previews are retired ([above](#no-deployed-pull-request-previews)) and no pull request run may get the deploy token, so callers only build on pull requests and run the deploy job only for a push or dispatch on `main` (the `if:` in the examples) |
| `pull_request` from a fork | Skipped (no token reaches fork code paths) |
| `push` or `workflow_dispatch` on another ref | Fails, unless `dry_run` (preview plan on branch `dry-run`) |
| Any other event, such as `pull_request_target` or `schedule` | Fails, dry run or not (#463) |

**Projects.** The token can edit every Pages project on the account, so
[`scripts/pages-deploy-app-projects.txt`](../scripts/pages-deploy-app-projects.txt)
says which repository may deploy which project (#463). The `deploy` job of a
real deploy checks it before the login and fails for a project that is not
listed. A new app adds its line there in a reviewed PR; a dry run needs none,
so a missing line shows only on the first real deploy. After adding it, start
a new run with `dry_run` off once `v1` has the line: re-running the failed
jobs uses the workflow version of the first attempt, with the old list.

**Runner.** The workflow chooses it, dry runs included. For a private repository
that is `singleton-home-1` for `plan` and `singleton-token` for `deploy`
(.github#484), `ubuntu-latest` for a public one. The `runs_on` input
has no effect (#463).

Two jobs, neither runs caller code:

1. `plan` (`contents: read`): validates `projects` and picks the mode.
2. `deploy` (`contents: read`, `id-token: write`): checks out this
   repository at the workflow's own SHA, runs `npm ci --ignore-scripts` on
   [`tools/wrangler`](../tools/wrangler/package.json) (exact versions and
   integrity from the lockfile) **before** any token exists, downloads the
   artifact and checks it with
   [`scripts/pages-app-output-check.sh`](../scripts/pages-app-output-check.sh):
   `index.html` at its root, no symlink inside it (.github#323; a backstop,
   since a downloaded artifact holds none), and no `_worker.js` (static files
   only, ADR-026 D1) unless `functions: true` (below). Before the Azure
   login, and on dry runs too, it prints `sub`, `repository_id`, `ref`,
   `event_name` and `job_workflow_ref` of this job's GitHub OIDC token
   (audience `api://AzureADTokenExchange`; never the token or the request
   token) (.github#531). It then reads the Cloudflare token from
   Key Vault over OIDC (`actions/azure-oidc-login`) and runs
   `wrangler pages deploy` from an empty directory, so no `wrangler.toml` or
   `.env` is read. Before wrangler runs, the job logs out of Azure
   (`always()`, so a failed Key Vault read still signs out; .github#294)
   and unsets the OIDC request variables, so wrangler cannot sign back in to
   Azure. The `*.pages.dev` URL goes to the job summary.

Pinned wrangler running with the token is the one stated exception in
`rules/ci.md` (Pato, 18 Dec 2026). Dependabot opens security updates for
`tools/wrangler`; a version bump regenerates the lockfile in a reviewed PR.
wrangler and miniflare pin many packages to an exact version, such as `ws`,
`undici` and `sharp`. While no newer wrangler installs a fixed version of
one, Dependabot can't open a PR: its run ends with
`security_update_not_possible`, and the alert is the only signal (#486).
Update wrangler if a release has the fix. If none has, add or change an
`overrides` entry in a manual PR. An entry replaces installed packages only,
not code compiled into wrangler's own file: that changes with a wrangler
release.

`overrides` give miniflare `ws` 8.23.4 (#472, #482). Drop the entry when the
miniflare that wrangler installs asks for that version or later. Check the
key of every entry again in each wrangler update: `ws@8.23.1` stops applying
once miniflare pins another version, and npm does not warn when an entry
matches nothing.

| Input | Default | Notes |
| --- | --- | --- |
| `projects` | (required) | `<pages-project>=<artifact-name>` per line |
| `production_branch` | `main` | Production branch of every listed Pages project. Keep `main`: the deploy app trusts `refs/heads/main` only, so a deploy from any other branch fails at the Azure login |
| `account_id` | Singleton account | `platform:GHA_CLOUDFLARE_ACCOUNT_ID` (engineering#20); not a secret |
| `key_vault_name` | `ssd-global-kv-prod-ae` | Holds the token |
| `token_secret_name` | `cloudflare-pages-api-token` | Pages Edit on one account |
| `client_id` | `ssd-appconfig-gha-oidc-prod` | Not a secret. That default app **cannot read the token and must never be given access to it**; pass `ssd-gha-pages-deploy-prod` (`12e5d608-a6c7-4a4a-8aaf-c068e14daa48`) for a real deploy (below) |
| `tenant_id`, `subscription_id` | Singleton tenant and subscription | As `app-config-read`; not secrets |
| `dry_run` | `false` | Plan, download, check, install wrangler, print the OIDC claims, print the commands; no Azure login, no Cloudflare token, nothing deployed |
| `functions` | `false` | Accept the ADR-033 `/api/bff` proxy Function in every listed output (see below) |
| `newest_release_tag` | `""` | Optional release tag. Set, each project deploys only while it is still the highest `<tag_prefix>X.Y.Z` tag, checked before wrangler or any token; an older one deploys nothing and passes with a notice. Skipped on a `dry_run`, which deploys nothing. `lib-publish.yml`'s Storybook uses it (#173) |
| `tag_prefix` | `v` | Prefix of the tags compared with `newest_release_tag` |
| `commit_hash` | `""` | Full commit SHA for `wrangler --commit-hash`. Empty: `github.sha` |

Callers grant `contents: read` and `id-token: write`. Output `url`: the `*.pages.dev` deployment URL (empty on a dry run or
when `newest_release_tag` was not the newest; with several projects, the
last one to finish).

**Credential.** A real deploy logs in as the Entra app
`ssd-gha-pages-deploy-prod` (`client_id: 12e5d608-a6c7-4a4a-8aaf-c068e14daa48`,
not a secret), which has Key Vault Secrets User on
`cloudflare-pages-api-token` only (`rules/secrets.md`). Its federated
credentials are for `refs/heads/main` only, never `pull_request`,
for any repository (Pato, engineering#147; the pull request logins were
removed in singleton-sd/engineering#461). `main` alone is not enough: a
plain `main` subject matches every job of a run on `main` in the caller
repo, including jobs of reusable workflows it calls from any repository,
that does not reference an `environment:` and may ask for an OIDC token, not
only this deploy job. That covers `push` and `workflow_dispatch` runs and
every event GitHub runs on the default branch (for example `schedule`,
`workflow_run`, `issue_comment`, `issues` and `repository_dispatch`; the
list is not complete). GitHub does not document the subject of a
`pull_request_target` job, which also runs on the base branch, so treat it
as matching too (.github#212). Other subjects do not match: `pull_request`,
`merge_group` (its ref is `refs/heads/gh-readonly-queue/...`), tags
(`ref:refs/tags/...`) and `environment:NAME`. Both lists assume GitHub's
default subject format: a custom OIDC subject template on the caller repo or
org changes what matches. "Never `pull_request`" is
about the credential subject, not about which code can reach the token: a
`pull_request_target` job that checks out the pull request head and grants
`id-token: write` would let pull request code reach it. Any job the subject
matches that runs the caller's code or third-party code (a marketing
production build, for example) could read the token too (`rules/ci.md`). (In
`pages-build-app.yml` only the `config` job holds `id-token: write`, and it
runs no caller code.) That is why no new credential is created for another
caller repo until singleton-sd/engineering#577 settles it, so a new app repo cannot deploy
with this workflow yet. Today the app trusts `main` of this
repository (self-test) and of `kit-ui` only. The `kit-ui` credential
(engineering#462) is for its Storybook deploy, which `lib-publish.yml`
makes through this workflow (#173), and is not in use until
singleton-sd/kit-ui#130 turns it on; it
stays only under the condition in `rules/ci.md` (the exception for
`singleton-sd/kit-ui`). Do
not give the default `client_id` (`ssd-appconfig-gha-oidc-prod`) access to
the token instead.

### The `/api/bff` Function (`functions: true`, #66)

App frontends ship static files only, with one exception (ADR-026 Amendment,
19 Dec 2026; `rules/ci.md`; engineering#171): the ADR-033 same-origin proxy
`functions/api/bff/[[path]].ts` (react-app-template#20). Both workflows take
an opt-in `functions` input that is off by default:

- **`pages-build-app.yml` with `functions: true`.** It installs the pinned
  wrangler from `tools/wrangler` (`--ignore-scripts`) before any caller code
  runs. After build and e2e, with no token, it runs
  `wrangler pages functions build functions --outdir <dist>/_worker.js --output-routes-path <dist>/_routes.json`
  in `working_directory`. It then requires `_routes.json` to include exactly
  `["/api/bff/*"]`, so every other path stays a static file. The build fails
  if `functions/` is missing, or if the caller's build already wrote
  `_worker.js` or `_routes.json`. It also fails if the build output contains
  a symlink, even one that points inside it (.github#323). With
  `functions: false`, "Refuse symlinks in dist" still runs before the
  upload (.github#341), the same as pages-build.yml and
  pages-build-app-config.yml.
- **`pages-deploy-app.yml` with `functions: true`.** It accepts a
  `_worker.js` directory (with `index.js`) only together with that
  `_routes.json`. Anything else is refused: a single-file `_worker.js`, a
  symlink, or a route other than `/api/bff/*`. The deploy job still runs no
  caller code: wrangler uploads the worker from an empty directory.
- **Off (the default).** Any `_worker.js` is refused, as before.

The proxy's secret (`BFF_ORIGIN_VERIFY_SECRET`) and `BFF_ORIGIN` are set on
the Cloudflare Pages **Production** environment only, never Preview, because
a Preview deployment would run unreviewed branch code. These workflows don't set
them (owner TODO in ADR-026).

```yaml
  build:
    permissions:
      contents: read
      packages: read
      id-token: write
    uses: singleton-sd/.github/.github/workflows/pages-build-app.yml@v1
    with:
      app_config: ${{ github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch') }}
      functions: true
  deploy:
    needs: build
    if: ${{ github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch') }}
    permissions:
      contents: read
      id-token: write
    uses: singleton-sd/.github/.github/workflows/pages-deploy-app.yml@v1
    with:
      client_id: 12e5d608-a6c7-4a4a-8aaf-c068e14daa48 # ssd-gha-pages-deploy-prod
      functions: true
      projects: |
        leasemate-fe=${{ needs.build.outputs.artifact_name }}
```

`self-test.yml` covers this with
[`tests/fixtures/pages-app-functions/`](../tests/fixtures/pages-app-functions/):
- `pages-build-app-functions` compiles the fixture;
- `pages-build-app-functions-check` checks the worker and routes, and that the
  same output is refused with the opt-in off;
- `pages-deploy-app-functions-dry-run` accepts it with `functions: true`.

`self-test.yml` (`pages-deploy-app-dry-run`) deploys two projects with
`dry_run: true`: the `pages-build-app` fixture and a second tiny site.
`pages-deploy-app-live` (#51) deploys a one-page site to the throwaway
projects `ssd-selftest-a` and `ssd-selftest-b` for real, logging in with the
dedicated Entra app `ssd-gha-pages-deploy-prod` (repo variables
`AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`; engineering#147),
**only on a push to `main`** (production of both projects). No pull request
run gets the deploy token (Pato, engineering#147; #136): every pull request,
fork, same-repo or Dependabot, runs it with `dry_run: true`, so there is no
OIDC login. Every push to `main` runs live, whoever the actor (#404: the old
exception for a Dependabot push assumed it gets no OIDC token or variables,
which #401 showed is wrong); a dry run on `main` fails the check, and
`pages-deploy-app-live-check` then smokes each production URL for this run's
commit. A failed live deploy or smoke fails `self-test` on `main`, so
`self-release` does not move the tag. A broken live deploy therefore shows
only after the merge, before the tag moves. The deploy app has trusted only
`main` since 23 Dec 2026 (singleton-sd/engineering#461), so Azure refuses the
login even if a pull request edits this `dry_run` condition. The condition
still decides when `main` deploys live. It is computed once, as the `dry_run`
output of `pages-deploy-app-live-site`, and both the deploy and the smoke use
that value. Review changes to it as security changes.
