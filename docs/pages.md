# Pages

Reusable marketing GitHub Pages pipeline. Callers pin `@v1`.

| Workflow | Role |
| --- | --- |
| [`pages-build.yml`](../.github/workflows/pages-build.yml) | Install, format, lint, test, Turnstile check, build, SEO/a11y, write `dist/.nojekyll`, upload artifact. `contents: read` only. |
| [`pages-build-app-config.yml`](../.github/workflows/pages-build-app-config.yml) | Same as `pages-build.yml`, then read public prefixes from Azure App Configuration (`id-token: write`) |
| [`pages-build-app.yml`](../.github/workflows/pages-build-app.yml) | React app frontends (ADR-026 D3): install with GitHub Packages read, App Configuration `PUBLIC_*`, build, the app's own e2e, upload artifact for the Cloudflare Pages deploy (#32). No marketing checks, no `.nojekyll`. |
| [`pages-deploy-app.yml`](../.github/workflows/pages-deploy-app.yml) | Deploy one or more `pages-build-app.yml` outputs to Cloudflare Pages with pinned wrangler (ADR-026 D4, #32): production on the production branch. Callers only build on pull requests and skip this deploy there; previews go through `pages-deploy-preview.yml` ([below](#app-deploys-pages-deploy-appyml)) |
| [`pages-deploy-preview.yml`](../.github/workflows/pages-deploy-preview.yml) | Cloudflare Pages previews (`pr-<n>`) and their cleanup for marketing sites and app frontends, deployed from a `workflow_run` caller on `main`, never from a pull request run (.github#129). Same-repository pull requests only; forks and Dependabot publish nothing. **Callers outside this repository must pass `dry_run: true` until Pato approves a caller credential**: the workflow refuses to log in for any other repository (`APPROVED_CALLERS` in [`scripts/pages-deploy-preview.mjs`](../scripts/pages-deploy-preview.mjs)). |
| [`pages-deploy.yml`](../.github/workflows/pages-deploy.yml) | Download artifact, rewrite `.nojekyll`, mint singleton-release App token, deploy production or preview. `dry_run: true` skips the token and push. |
| [`pages-deploy-production.yml`](../.github/workflows/pages-deploy-production.yml) | Production deploy with the App key from Key Vault over main-only OIDC (no repo secret). Keeps the preview folder; an empty one fails before any push. Deploys queue per repository. See [below](#production-deploys-pages-deploy-productionyml). |
| [`pages-smoke.yml`](../.github/workflows/pages-smoke.yml) | Check out this reusable workflow's own repo and SHA and run [`scripts/smoke-live.mjs`](../scripts/smoke-live.mjs) against the live URL |

Org starters (copied into a new repo from the workflow template picker):

- [`workflow-templates/pages-production.yml`](../workflow-templates/pages-production.yml)
- [`workflow-templates/pages-preview.yml`](../workflow-templates/pages-preview.yml)

Visual review and the sticky preview comment are in `pages-visual.yml` (see
below). Extra Playwright jobs stay in the caller.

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
  empty outputs, never a failure. **On a preview build `site_url` is still
  the canonical, normally the production URL**: smoke a preview at its
  preview URL, not `site_url`. Use them for `pages-smoke.yml`, since a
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
report, visual-review and preview-comment jobs. Call it from a workflow on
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
    with:
      preview_url: https://example.singletonsd.com/pr-preview/pr-${{ github.event.number }}/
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
  the capture job, so the report compares against the new base. To host it in the
  preview as well, download that artifact into `dist/visual` before your
  preview deploy and pass `report_url`.
- **Comment**: one sticky comment (the old one is deleted and a new one
  posted) and a block at the top of the pull request body link the preview,
  the report and the run, one of each per `report_name`. Not on fork pull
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
  request, not the event. A closed, unmerged pull request, or a re-run for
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

## Previews: `pages-deploy-preview.yml`

Cloudflare Pages previews and their cleanup for marketing sites and app
frontends (.github#129; host: Cloudflare Pages, engineering#434; production
of marketing sites stays on GitHub Pages).

**The rule.** No `pull_request` or `pull_request_target` run logs in to the
cloud or gets a deploy token (Pato, .github#129, 22 Dec 2026; `rules/ci.md`;
as [App frontends](#app-frontends-pages-build-appyml) says, a pull request
run must never log in). A branch can change its own workflow, and the Cloudflare
token can edit every Pages project on the account. The pull request run
only builds, with the build workflow's own permissions (`contents: read` for
`pages-build.yml`; `contents: read`, `packages: read` and `id-token: write`
for `pages-build-app.yml`, granted only because GitHub checks nested-job
permissions at parse time: its `config` job never logs in on a pull
request), and uploads the site.

**The one exception: `workflow_run` on `main`.** Only this workflow's
`deploy` and `cleanup` jobs log in. They read the Cloudflare token, and
only when they are called from a `workflow_run` workflow on `main` that does
nothing else:
- no checkout or run of the pull request's code, no other step and no other
  job with `id-token: write`;
- the pull request number and head commit come from the triggering run and
  the GitHub API, never from the artifact (Pato's limit 2 on .github#129);
- the artifact is untrusted data. It is checked (`index.html` at its root;
  no `_worker.js` unless `functions: true`) and uploaded with pinned wrangler
  from an empty directory. Nothing in it runs;
- same-repository pull requests only. Nothing is published for a fork, a
  Dependabot pull request or a run that is not a `pull_request` run.

> **Warning: never add steps or jobs to the deploy caller
> (`preview-deploy.yml` below).** A `workflow_run` workflow runs with `main`'s
> permissions on behalf of a pull request. A step there that checks out,
> installs or runs the pull request's code, or reads its artifact as
> anything but data, hands that code the token (the classic `workflow_run`
> "pwn request"). Keep it to the single `uses:` job.

`deploy` and `cleanup` always run on GitHub-hosted `ubuntu-latest`, whatever
`runs_on` says, so a job that holds a token never shares a reused
self-hosted runner with pull request code (`scripts/runner-allowlist.json`).
In a private repository these two short jobs use hosted minutes, dry runs
included. `runs_on` picks only the `plan` runner, which has no `id-token`.
Because `plan` may run on a runner the caller picks, `deploy` and `cleanup`
check again, before any download or token: the caller gate below, the run
id, head commit, event, head repository and actors against the triggering
run (and, for a deploy, that it succeeded), and that the pull request is a
same-repository one on that branch at that commit.

**No caller can log in yet.** The caller credential waits on Pato's decision
(decision card on .github#258). Until a credential is approved and created:
- the workflow refuses every live run outside this repository
  (`APPROVED_CALLERS` in
  [`scripts/pages-deploy-preview.mjs`](../scripts/pages-deploy-preview.mjs)),
  before any login;
- **do not adopt the org starter for a new site.** Wire this workflow with
  `dry_run: true` and wait for the credential. The starter
  `workflow-templates/pages-preview.yml` is legacy that predates the rule: it
  deploys GitHub Pages `pr-preview/` previews from the pull request run with
  the release App key. It stays only until the existing sites move (out of
  scope for .github#129).

The `client_id` has no default and must be the preview identity. The App
Configuration and release (`ssd-gha-release-oidc`) client IDs are refused by
value, and so is the caller's repository-level `AZURE_RELEASE_CLIENT_ID`
variable, if set. The token is read only from `ssd-global-kv-prod-ae` /
`cloudflare-pages-api-token` (the defaults); any other `key_vault_name` or
`token_secret_name` fails, on dry runs too.

**What the credential will need** (decision card on .github#258):
- **Pin exactly `@v1`** in the deploy caller, not `@v1.x.y`. The recommended
  credential matches `job_workflow_ref` exactly on `@refs/tags/v1`.
- **The immutable OIDC subject.** `leasemate-marketing`, `poc-plattform-kit`
  and this repository use `repo:singleton-sd@275041854/<repo>@<id>:...`. The
  credential must match that form as well as the plain one. A renamed or
  re-created repository stops matching ([release docs](release.md)).
- **Private repositories on GitHub Free.** GitHub environments limited to
  `main` are not available for private repositories on our plan (Pato,
  .github#129, 22 Dec), so an environment-based credential cannot cover
  private app frontends. The choice of credential decides whether private
  callers can ever deploy.

### Caller: a marketing site

Before the first preview:
- The Cloudflare Pages project (`leasemate-marketing` here) must already
  exist. Wrangler does not create it in this flow.
- `workflow_run` fires only from the workflow file on the default branch, so
  `preview-deploy.yml` must be merged to `main` before any preview appears.

The caller has two workflows:

```yaml
# .github/workflows/preview-build.yml: builds only, no token.
name: preview-build
on:
  pull_request:
    types: [opened, synchronize, reopened, closed]
permissions: {}
jobs:
  build:
    if: ${{ github.event.action != 'closed' }}
    permissions:
      contents: read
    uses: singleton-sd/.github/.github/workflows/pages-build.yml@v1
    with:
      # Fixed test values (rules/ci.md): a preview form never submits to the
      # live leads API.
      turnstile_policy: always
      # Cloudflare's always-pass dummy site key (public, not a secret).
      public_turnstile_site_key: 1x00000000000000000000AA
      public_lead_intake_enabled: "false"
      # preview_base_path stays empty: the preview is at the host's root.
  # Runs on close, so that run completes and triggers the cleanup. Same
  # runner choice as the shared workflows (.github#70); it holds no token.
  closed:
    if: ${{ github.event.action == 'closed' }}
    runs-on: ${{ fromJSON(format('{0}', github.event.repository.private) == 'true' && '["self-hosted","linux","amd64","singleton-home-1"]' || '["ubuntu-latest"]') }}
    permissions: {}
    steps:
      - run: echo "closed"
```

```yaml
# .github/workflows/preview-deploy.yml: runs from main. Never add steps or
# jobs here (see the warning above).
name: preview-deploy
on:
  workflow_run:
    workflows: [preview-build]
    types: [completed]
permissions: {}
jobs:
  preview:
    permissions:
      contents: read
      actions: read
      pull-requests: read
      id-token: write
    uses: singleton-sd/.github/.github/workflows/pages-deploy-preview.yml@v1
    with:
      projects: leasemate-marketing=pages-dist
      dry_run: true # until a caller credential is approved (.github#129)
```

The marketing preview values:
- **Turnstile:** `turnstile_policy: always` with Cloudflare's dummy site key
  `1x00000000000000000000AA`, as the legacy starter passes. Without them the
  preview builds with the repository's real `PUBLIC_TURNSTILE_SITE_KEY` on a
  new host, `pr-<n>.<project>.pages.dev`, that the widget's hostname list
  does not include. UNVERIFIED: that the dummy key renders on `*.pages.dev`
  (Cloudflare documents it for testing on any host; not tried on our sites).
- **Leads API:** `public_lead_intake_enabled: "false"`, so the preview does
  not post leads to production (`rules/ci.md`: lead forms in a preview do not
  submit to the live API). Do not add preview hosts to the live API's CORS
  origins (`CORS_ALLOWED_ORIGINS`). UNVERIFIED: that each site's form stops
  submitting when lead intake is off. Check it in the site's code before you
  rely on it.
- **Base path:** leave `preview_base_path` empty (the default). Do not copy
  the starter's `/pr-preview/pr-<n>/`: on Cloudflare the preview is at the
  root of `pr-<n>.<project>.pages.dev`.

### Caller: an app frontend

The build calls `pages-build-app.yml`, which uploads `pages-app-dist` by
default. **The deploy caller must list that artifact**: with the marketing
`pages-dist`, the plan never finds it and every run skips, with no error.
Set `projects` to `<project>=pages-app-dist` (or the `artifact_name` your
build passes), and `functions: true` when the build uses it:

```yaml
# .github/workflows/preview-build.yml
name: preview-build
on:
  pull_request:
    types: [opened, synchronize, reopened, closed]
permissions: {}
jobs:
  build:
    if: ${{ github.event.action != 'closed' }}
    # All three, even with app_config: false (parse-time check).
    permissions:
      contents: read
      packages: read
      id-token: write
    uses: singleton-sd/.github/.github/workflows/pages-build-app.yml@v1
    with:
      app_config: false
      functions: true # only if the app has the /api/bff Function
  closed:
    if: ${{ github.event.action == 'closed' }}
    runs-on: ${{ fromJSON(format('{0}', github.event.repository.private) == 'true' && '["self-hosted","linux","amd64","singleton-home-1"]' || '["ubuntu-latest"]') }}
    permissions: {}
    steps:
      - run: echo "closed"
```

```yaml
# .github/workflows/preview-deploy.yml: never add steps or jobs here.
name: preview-deploy
on:
  workflow_run:
    workflows: [preview-build]
    types: [completed]
permissions: {}
jobs:
  preview:
    permissions:
      contents: read
      actions: read
      pull-requests: read
      id-token: write
    uses: singleton-sd/.github/.github/workflows/pages-deploy-preview.yml@v1
    with:
      projects: backoffice-fe=pages-app-dist
      functions: true # the same value as the build
      dry_run: true # until a caller credential is approved (.github#129)
```

An app preview is not a full copy of the app:
- **No store values.** `pages-build-app.yml` never logs in to App
  Configuration on a pull request, so the preview has no `PUBLIC_*` values
  from the store.
- **No BFF.** With `functions: true`, `BFF_ORIGIN` and
  `BFF_ORIGIN_VERIFY_SECRET` are set on the Pages Production environment only
  ([below](#the-apibff-function-functions-true-66)), so `/api/bff` on a
  `pr-<n>` preview cannot proxy.

### How a run is decided

| Triggering run | Result |
| --- | --- |
| Not a `pull_request` run, or a fork's or Dependabot's | Skip; no token |
| No pull request with that head commit in this repository | Skip |
| Exactly one open pull request at that commit; the run succeeded and uploaded every listed artifact | Deploy to branch `pr-<n>`; outputs `url` (branch alias) and `urls` |
| Any other run, with closed pull requests (merged or not) at that commit | Cleanup: delete the `pr-<n>` preview deployments of each (at most 10, with a warning past that); one already deleted is a no-op |
| Anything else (for example the closed event's run after a reopen) | Skip: the preview stays as it is |

So the caller's build must not run on the `closed` event (the examples'
`if:`): a close run that uploads the site would deploy instead of clean up.

Deploy and cleanup of one pull request run one at a time, in order (one
concurrency group per pull request, `queue: max`; cleanup is a matrix, one
leg per closed pull request). Each reads the pull request again before the
token is read:
- a cleanup for a pull request that was reopened keeps the preview (#99);
- a deploy for a pull request that is now closed, or has a newer head, stops.

Outputs:
- `mode`: `deploy`, `cleanup` or `skip`;
- `url` and `urls`: the preview URL of the first project, and one
  `<project>=<url>` per line (empty unless deployed);
- `cleaned`: `true` when the cleanup deleted (or, on a dry run, would delete)
  the previews, `false` when the pull request was reopened and they were
  kept; the last leg's value when several closed pull requests share the
  commit.

| Input | Default | Notes |
| --- | --- | --- |
| `projects` | (required) | `<pages-project>=<artifact-name>` per line, at most 10; artifact names must not start with `.`. The project must exist |
| `client_id` | `""` | Preview identity; required unless `dry_run`. The App Configuration and release identities are refused |
| `dry_run` | `false` | Plan, download, check, print; no login, nothing deployed or deleted |
| `functions` | `false` | As in `pages-deploy-app.yml`; match the build's value |
| `runs_on` | `""` | JSON runner labels for the `plan` job only. Empty: `[self-hosted, linux, amd64, singleton-home-1]` in a private repository, `ubuntu-latest` otherwise. `deploy` and `cleanup` always run on `ubuntu-latest` |
| `key_vault_name`, `token_secret_name` | `ssd-global-kv-prod-ae`, `cloudflare-pages-api-token` | Only this pair is accepted |
| `account_id`, `tenant_id`, `subscription_id` | As `pages-deploy-app.yml` | Not secrets |
| `self_test_state` | `""` | This repository's self-test only |

**Residual risks** (on .github#258 for Pato):
- The Cloudflare token cannot be scoped per Pages project. A caller with a
  credential could deploy or delete `pr-<n>` previews of another
  repository's project. The workflow always uses a `pr-<n>` branch, never
  production.
- A credential that matches `job_workflow_ref` pins the workflow's code, not
  the runner its jobs run on. That is covered because `deploy` and `cleanup`
  are pinned to GitHub-hosted runners and re-check what `plan` decided.
- Previews run the pull request's own code in visitors' browsers, and with
  `functions: true` also its `/api/bff` Function. Keep secrets off the Pages
  Preview environment.

`self-test` runs it from a test caller, with a synthetic pull request
numbered by the run id:
- `pages-deploy-preview-open` deploys a preview of `ssd-selftest-a`;
- `pages-deploy-preview-reopened` runs a cleanup that finds the pull request
  open again and keeps the preview; `pages-deploy-preview-kept-check` smokes
  the URL output;
- `pages-deploy-preview-closed` deletes it; `pages-deploy-preview-closed-check`
  waits until the alias is gone (a 404, or a 200 without the preview's
  marker) and retries on a network error or a 5xx.

These jobs run live only on a push to `main`, with this repository's
existing login, and dry on pull requests.
[`scripts/pages-deploy-preview.test.mjs`](../scripts/pages-deploy-preview.test.mjs)
(`self-ci`) covers the plan, the re-read, the cleanup, the encoding of
workflow commands and the workflow's shape.

## Production deploys: `pages-deploy-production.yml`

Production deploy for marketing sites whose repository has the four
`AZURE_RELEASE_*` variables and a `main`-only federated credential on the
release app (.github#126, .github#110). No repository secret is accepted:
the singleton-release App key comes from Key Vault through
[`actions/release-app-token`](../actions/release-app-token/action.yml). It is
a separate file from `pages-deploy.yml` because GitHub checks a reusable
workflow's job permissions against the caller's grant when the run starts:
adding `id-token: write` to `pages-deploy.yml` would stop every `@v1` caller
that grants `contents: read` and `actions: read`. `pages-deploy.yml` is
unchanged and keeps its repository secret until its callers move.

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

Set `RELEASE_APP_ID`, `AZURE_RELEASE_CLIENT_ID`, `AZURE_TENANT_ID` and
`AZURE_RELEASE_KEY_VAULT_NAME` as repository variables (see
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
    # token (.github#129), and the deploy app trusts refs/heads/main only.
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
to `kit-ui`: its credential is only for the Storybook deploy of #173, under
the condition in `rules/ci.md`.

`self-test.yml` builds [`tests/fixtures/pages-app/`](../tests/fixtures/pages-app/)
with no store values: `app_config: true` on its pull requests, where the
`config` job is skipped (#234), and `app_config: false` on `main`. Its build
and e2e scripts fail if
`NODE_AUTH_TOKEN` or an OIDC request token reaches them.

### Default branch other than `main`

The `config` job follows the caller's default branch
(`github.event.repository.default_branch`), but `pages-deploy-app.yml`
deploys production only from `production_branch`, which stays `main`
because the deploy credential trusts `refs/heads/main` only. In a caller
whose default branch is not `main` the two disagree: a push to `main` skips
the `config` job, so the caller examples in this section would deploy a build with no
store values to production (with only the warning), and a push to the
default branch reads the store but cannot deploy. Keep the default branch
`main` in every caller; today the only caller, `react-app-template`, does
(.github#238).

## App deploys: `pages-deploy-app.yml`

Deploys `pages-build-app.yml` outputs to Cloudflare Pages (ADR-026 D4 and
its 18 Dec 2026 amendment, #32). One caller run can deploy several Pages
projects: `projects` takes one `<pages-project>=<artifact-name>` per line
(at most 10), deployed as a matrix (`fail-fast: false`).

When it deploys ([`scripts/pages-deploy-app-plan.mjs`](../scripts/pages-deploy-app-plan.mjs)):

| Trigger | Result |
| --- | --- |
| `push` or `workflow_dispatch` on `production_branch` | Production deploy |
| `pull_request` from the same repository | Preview on branch `pr-<number>`. **Do not call it there:** no `pull_request` or `pull_request_target` run logs in to the cloud or gets a deploy token. Callers only build on pull requests; [`pages-deploy-preview.yml`](../.github/workflows/pages-deploy-preview.yml) deploys the preview from a `workflow_run` run on `main` (.github#129). The login would fail anyway: the deploy app trusts `main` only |
| `pull_request` from a fork | Skipped (no token reaches fork code paths) |
| Anything else | Fails, unless `dry_run` (preview plan on branch `dry-run`) |

Two jobs, neither runs caller code:

1. `plan` (`contents: read`): validates `projects` and picks the mode.
2. `deploy` (`contents: read`, `id-token: write`): checks out this
   repository at the workflow's own SHA, runs `npm ci --ignore-scripts` on
   [`tools/wrangler`](../tools/wrangler/package.json) (exact versions and
   integrity from the lockfile) **before** any token exists, downloads the
   artifact and checks it with
   [`scripts/pages-app-output-check.sh`](../scripts/pages-app-output-check.sh):
   `index.html` at its root, and no `_worker.js` (static files only, ADR-026
   D1) unless `functions: true` (below). It then reads the Cloudflare token from
   Key Vault over OIDC (`actions/azure-oidc-login`) and runs
   `wrangler pages deploy` from an empty directory, so no `wrangler.toml` or
   `.env` is read. Before wrangler runs, the job logs out of Azure and
   unsets the OIDC request variables, so wrangler cannot sign back in to
   Azure. The `*.pages.dev` URL goes to the job summary.

Pinned wrangler running with the token is the one stated exception in
`rules/ci.md` (Pato, 18 Dec 2026). Dependabot opens security updates for
`tools/wrangler`; a version bump regenerates the lockfile in a reviewed PR.

| Input | Default | Notes |
| --- | --- | --- |
| `projects` | (required) | `<pages-project>=<artifact-name>` per line |
| `production_branch` | `main` | Production branch of every listed Pages project. Keep `main`: the deploy app trusts `refs/heads/main` only, so a deploy from any other branch fails at the Azure login |
| `account_id` | Singleton account | `platform:GHA_CLOUDFLARE_ACCOUNT_ID` (engineering#20); not a secret |
| `key_vault_name` | `ssd-global-kv-prod-ae` | Holds the token |
| `token_secret_name` | `cloudflare-pages-api-token` | Pages Edit on one account |
| `client_id` | `ssd-appconfig-gha-oidc-prod` | Not a secret. That default app **cannot read the token and must never be given access to it**; pass `ssd-gha-pages-deploy-prod` (`12e5d608-a6c7-4a4a-8aaf-c068e14daa48`) for a real deploy (below) |
| `tenant_id`, `subscription_id` | Singleton tenant and subscription | As `app-config-read`; not secrets |
| `dry_run` | `false` | Plan, download, check, install wrangler, print the commands; no Azure login, no token, nothing deployed |
| `functions` | `false` | Accept the ADR-033 `/api/bff` proxy Function in every listed output (see below) |

Callers grant `contents: read` and `id-token: write`.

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
caller repo until the #129 credential decision settles the subject, so a new app repo cannot deploy
with this workflow yet. Today the app trusts `main` of this
repository (self-test) and of `kit-ui` only. The `kit-ui` credential
(engineering#462) is for its Storybook deploy through this workflow
(#173) and is not in use until #173 and singleton-sd/kit-ui#130 ship; it
stays only under the condition in `rules/ci.md` (the exception for
`singleton-sd/kit-ui`), and until #173 ships the `storybook-deploy` job of
`lib-publish.yml` stays off. Do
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
  `_worker.js` or `_routes.json`.
- **`pages-deploy-app.yml` with `functions: true`.** It accepts a
  `_worker.js` directory (with `index.js`) only together with that
  `_routes.json`. Anything else is refused: a single-file `_worker.js`, a
  symlink, or a route other than `/api/bff/*`. The deploy job still runs no
  caller code: wrangler uploads the worker from an empty directory.
- **Off (the default).** Any `_worker.js` is refused, as before.

The proxy's secret (`BFF_ORIGIN_VERIFY_SECRET`) and `BFF_ORIGIN` are set on
the Cloudflare Pages **Production** environment only, never Preview, because
`pr-<n>` previews run the PR's own Function code. These workflows don't set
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
OIDC login. A push to `main` runs live (a Dependabot push stays dry, with a
warning, because it gets no OIDC token or variables; such a commit can move
the tag with no live proof, and the next push to `main` proves it again; any
other dry run on `main` fails the check), and
`pages-deploy-app-live-check` then smokes each production URL for this run's
commit. A failed live deploy or smoke fails `self-test` on `main`, so
`self-release` does not move the tag. A broken live deploy therefore shows
only after the merge, before the tag moves. The deploy app has trusted only
`main` since 23 Dec 2026 (singleton-sd/engineering#461), so Azure refuses the
login even if a pull request edits this `dry_run` condition. The condition
still decides when `main` deploys live. It is computed once, as the `dry_run`
output of `pages-deploy-app-live-site`, and both the deploy and the smoke use
that value. Review changes to it as security changes.
