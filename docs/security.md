# Security

[`actions/azure-oidc-login`](../actions/azure-oidc-login/README.md) logs in
to Azure with GitHub OIDC (`azure/login`) and optionally reads Key Vault
secrets. OIDC only: no client secret, log secret names never values.
Ordinary CI runs on the self-hosted org runners in private repos (the
`singleton-home-1` amd64 runners, `singleton-token` for jobs that hold a
token, and `singleton-ci-docker` on coolify-1 for `linux/arm64` image builds)
and on `ubuntu-latest` in public ones, never on the `singleton-oracle`
deploy runners (.github#70, .github#120).

Callers that read Key Vault must use this action. A live Azure login is not
exercised in this repository.

## `security-scan.yml`

Reusable workflow any singleton-sd repo calls from its `ci.yml`. It is the
enforcement point for the shared-CI contract (org rulesets cannot force it on
private repos on GitHub Free).

Callers pin `@v1` (or an immutable `@v1.x.y`), never `@main`. Only this
repository's `self-test.yml` uses the local `./` path.

```yaml
jobs:
  security:
    uses: singleton-sd/.github/.github/workflows/security-scan.yml@v1
    permissions:
      contents: read
      pull-requests: read
```

No secrets. Top-level `permissions: {}`; the scan job uses `contents: read`
and `pull-requests: read` (dependency review).

| Input | Default | Notes |
| --- | --- | --- |
| `working_directory` | `.` | Directory that holds `.github/workflows` (and `workflow-templates` if present) |
| `dependency_review` | `auto` | `auto` runs only when the caller is public and the event is `pull_request`. `true` / `false` force on or off. Private repos always skip |
| `enforce_banned_steps` | `true` | Fail on `scripts/banned-steps.json` entries with `enforce: true` |
| `fail_on_findings` | `true` | Fail the job when a scanner reports enforced findings |

The workflow checks out the **caller**, then checks out this repository at
`${{ job.workflow_sha }}` into `.github-workflows-src` only for the contract
script. Scanner binaries are downloaded at a pinned version and checksum
verified (actionlint 1.7.12, zizmor 1.33.1, gitleaks 8.30.1). It does not use
`gitleaks/gitleaks-action`.

### What runs

| Scanner | Target | Fail | Warn |
| --- | --- | --- | --- |
| **actionlint** | Caller `.github/workflows` and `workflow-templates` | Any actionlint error | — |
| **zizmor** | Same paths, offline, regular persona | High-severity audits, including `unpinned-uses` (third-party `uses:` must be a 40-hex SHA; `singleton-sd/*` may be `@v1` / `@v1.x.y`, or `@v2` / `@v2.x.y` once it exists) | Medium, low, and informational findings |
| **gitleaks** | PR diff (`base..head`) or push range of the **caller** repo | Any finding | — |
| **dependency review** | Public `pull_request` only (`actions/dependency-review-action`) | High or worse, when the step runs | Skip line `skipped: private repo` on private callers |
| **caller contract** | Caller workflow files via `scripts/check-caller-contract.mjs` | Tag/branch-pinned third-party actions, `secrets: inherit`, a job that calls a reusable workflow or runs steps without a `permissions:` block of its own (`job-permissions`, .github#124; a top-level block does not count, `permissions: {}` does), or `read-all`/`write-all` anywhere, banned steps with `enforce: true` | Banned steps with `enforce: false`; a `docker://` step not pinned by `@sha256:<digest>` (`docker-digest`, .github#412; an error from the next `v1` release). Any finding in the caller's own composite or container actions (`action.yml` or `action.yaml` under `actions/` or `.github/actions/` of the scanned directory, and every local `uses: ./path` a workflow or composite step names, resolved from the checkout root: `--repo-root`, which security-scan sets to `GITHUB_WORKSPACE`; symbolic links followed inside the checkout; security-scan's own `.github-workflows-src` checkout excluded with `--exclude`, .github#428): `unpinned-uses`, `docker-digest` (including `runs.image`), banned steps, parse errors, and `action-unread` for a link out of the repository, an unreadable entry, an `actions/` or `.github/actions/` that links to the scanned directory or a parent of it, or a path in a directory the scan excludes (the shared checkout), all errors from the next `v1` release with .github#412 step 2 (.github#426) |
| **runner policy** | Private callers only, via `scripts/check-runner-policy.mjs` (.github#70) | A `pull_request` that adds a job on `ubuntu-*`, `macos-*` or `windows-*`, or switches one to it, unless [`scripts/runner-allowlist.json`](../scripts/runner-allowlist.json) lists it. Any job, on any event and whatever the allow-list says, that names the `singleton-release` label in `runs-on` or passes it in `runs_on`, `docker_runs_on` or `sync_runs_on` (also when written literally inside an expression, in a reusable-workflow input whose name has `run` or `label` in it, or in the matrix key a runner reads as `${{ matrix.<key> }}`), or asks, in a literal `runs-on` or a shared workflow's JSON `runs_on`, for a runner with no pool label (`[self-hosted, linux, arm64]`, `[linux]`; a runner group counts as a pool, and one named `singleton-release` (also from a matrix) as naming it; the release runner group's own name is matched once engineering#506 records it, #201. The same request built from the matrix, in a file GitHub does not run (`workflow-templates/`, a nested `.github/workflows`), or in another called workflow's input such as `runner` is a warning), which GitHub may give the release runner (.github#183). The repository root's workflows are checked for this whatever `working_directory` says, anything it cannot resolve exactly (an expression from inputs, `needs` or `fromJSON`, a dynamic matrix, a matrix key some combination leaves undefined, a shared `runs_on` that `fromJSON` cannot read, a file it cannot parse, though the existing YAML parse error still applies under the scan root) is a warning unless the value literally contains the label, and these errors fail the scan even with `fail_on_findings: false`. Known gap: that runner's group admits repositories, not workflows (singleton-sd/engineering#506), so any workflow of an allowed repo, including one a pull request changes, can still ask for it. This check reports such a request; it cannot stop the job from running in the same event, so the gap stays open until the runner group or the runner's labels close it. Only this repo's shared workflows route jobs there | Hosted jobs that were already there (an image bump included); every hosted job on a push; a runner set by an expression (any label not written literally in the workflow, such as one from `vars`, inputs, `needs` outputs or `format()`, is not seen) |

Gitleaks runs with `--redact`. The job never uploads a findings report and
never writes secret values or matched content to the summary or logs. The
summary lists **counts and rule names only**.

Banned inline copies live in [`scripts/banned-steps.json`](../scripts/banned-steps.json).
Each entry has a `replacement` and `enforce` flag. Only inline `azure/login`
is enforced today (use [`actions/azure-oidc-login`](../actions/azure-oidc-login/README.md)).
GitHub App token mint, release commit-back, and spool-deploy warn until those
shared replacements ship; `flip_when` on each entry says which follow-up flips
the flag.

### How to read the summary

The job summary always includes `workflow_ref`, the caller `sha`, and
`workflow_sha`, then one line per scanner:

```
- **actionlint**: pass (count 0; rules: none)
- **zizmor**: fail (count 2; rules: unpinned-uses)
- **gitleaks**: pass (count 0; rules: none)
- **dependency-review**: skip (count 0; skipped: private repo)
- **caller-contract**: fail (count 1; rules: secrets-inherit)
- **runner-policy**: pass (count 0; skipped: not a private repository (or visibility unknown))
```

The runner policy wants CI in private repos on the self-hosted org runners:
the shared workflows default to `[self-hosted, linux, amd64, singleton-home-1]`
(with or without Docker, .github#120), and `linux/arm64` image builds use
`[self-hosted, linux, arm64, singleton-ci-docker]`. None has sudo, and the
Docker engines refuse privileged containers. Every `singleton-home-1` job gets
a fresh container.

The jobs that hold a token go to `singleton-token` instead, a small pool
without Docker, apart from the jobs that run caller test code (.github#441,
.github#484):

| Workflow | Jobs |
|---|---|
| `release-version.yml` | `push` |
| `lib-publish.yml` | `tag`, `record`, `publish` |
| `assets-publish.yml` | `pages` |
| `assets-publish-github-packages.yml` | `github-packages` |
| `autofix.yml` | `push` |
| `config-read.yml` | `read` |
| `pages-build-app.yml`, `pages-build-app-config.yml` | `config` |
| `pages-visual-images.yml` | `post`, `cleanup` |
| `pages-deploy-app.yml` | `deploy`, also for the Storybook of `lib-publish.yml` |
| `pages-deploy-production.yml` | `deploy` |
| `db-template-sync.yml` | `sync`; a caller on a schedule passes `sync_runs_on` |
| `app-template-update.yml` | `update`; a caller on a schedule passes `sync_runs_on` |

These stay where they are:

- `app-image.yml` `push` builds with Docker on arm64.
- `assets-publish.yml` `npm` needs a GitHub-hosted runner for npm Trusted
  Publishing.
- `pages-deploy.yml` is deprecated (.github#360).
- `pages-visual.yml` `comment` and `cleanup` can only write to pull requests. The
  pool is for `id-token: write`, GitHub App tokens, and `packages` or `contents`
  write (handbook, `rules/ci.md`).

`scripts/runner-routing.test.sh` holds both lists. It fails for a job with a
write permission or a GitHub App token that is in neither; it does not see a
token passed only as a secret.

If the pool is down, these jobs wait, those of pull requests included, and later
releases and deploys wait behind them. They go on when it is back. GitHub
cancels a job that has waited 24 hours. Once the pool is back, use **Re-run
failed jobs** on that run. For a release or publish run, re-run only when no
other release run waits or runs. A re-run joins the caller's release queue,
where GitHub keeps only the newest waiting run, so it can replace a newer run
and then fail itself because `main` moved. If the old run stopped before its
tag was pushed and a newer run exists, leave the old one: the newer run
releases its commits. After 7 days `release-version.yml`'s bundle is gone
too: no tag was pushed, so start a new run ([release.md](release.md)). If a
later job's build artifact has expired, see the recovery steps in
[lib.md](lib.md) (`tag`, `record` and `publish`) or
[assets.md](assets.md#recovering-a-partial-release) (`pages` and
[GitHub Packages](assets.md#github-packages)).

A caller's `runs_on` still wins, except in `pages-deploy-app.yml`, but only for
runs that start after it is merged. Don't use it to move a release that already
waits.

Ask for the label alone, `runs-on: [singleton-token]`: with `self-hosted`
beside it the job never gets a runner. When a repo-local job may use it is in
the handbook, `rules/ci.md`.

A job that still needs a GitHub-hosted runner goes in
`scripts/runner-allowlist.json` with `repo`, `workflow`, `job` and a
`reason`, in a PR to this repo. `repo: "*"` is only for jobs that a template
copies into every derived repo. Public repos, and runs whose event has no
repository (schedule), are skipped. A `runs-on` written as an expression
only warns. A `runs_on`, `docker_runs_on` or
`sync_runs_on` passed to a shared workflow counts like `runs-on`;
`[self-hosted, …, ubuntu-…]` is not GitHub-hosted. A job that can run only
in a public repo is skipped: its `if:` is an `&&` chain with
`github.event.repository.visibility == 'public'` or `format('{0}',
github.event.repository.private) == 'false'`. Not
`!github.event.repository.private`: that is true on a schedule run, whose
event has no repository, so the job would run hosted in a private repo.

`fail` with `fail_on_findings: true` (the default) fails the job. `warn` does
not. `skip` is not a failure.

### Exceptions

Do not weaken a scanner in a caller to silence a finding. Open a pull request
against this repository as described in [`docs/proposing.md`](proposing.md):
one concern, SHA-pinned actions, and a `self-test` fixture that proves the
change. Typical exception shapes:

- Add a `flip_when` follow-up and keep `enforce: false` until the shared
  replacement exists (already the case for three banned steps).
- Tighten or document a zizmor policy in this workflow, with a test.
- Callers may set `fail_on_findings: false` only as a temporary rollout
  switch; that is not an exception to the contract.
