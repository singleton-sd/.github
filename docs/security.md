# Security

[`actions/azure-oidc-login`](../actions/azure-oidc-login/README.md) logs in to
Azure with GitHub OIDC (`azure/login`) and optionally reads Key Vault secrets.
OIDC only: no client secret, log secret names never values. Ordinary CI runs
on the self-hosted org runners in private repos (the `singleton-home-1` amd64
runners, `singleton-ci-docker` on coolify-1 for `linux/arm64` image
builds, and the dedicated `singleton-release` runner on coolify-1 for
`lib-publish.yml` `tag` and `publish`, .github#170) and on `ubuntu-latest` in public ones, never on the
`singleton-oracle` deploy runners (.github#70, .github#120).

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
| **zizmor** | Same paths, offline, regular persona | High-severity audits, including `unpinned-uses` (third-party `uses:` must be a 40-hex SHA; `singleton-sd/*` may be `@v1` / `@v1.x.y`) | Medium, low, and informational findings |
| **gitleaks** | PR diff (`base..head`) or push range of the **caller** repo | Any finding | — |
| **dependency review** | Public `pull_request` only (`actions/dependency-review-action`) | High or worse, when the step runs | Skip line `skipped: private repo` on private callers |
| **caller contract** | Caller workflow files via `scripts/check-caller-contract.mjs` | Tag/branch-pinned third-party actions, `secrets: inherit`, a job that calls a reusable workflow or runs steps without a `permissions:` block of its own (`job-permissions`, .github#124; a top-level block does not count, `permissions: {}` does), or `read-all`/`write-all` anywhere, banned steps with `enforce: true` | Banned steps with `enforce: false` |
| **runner policy** | Private callers only, via `scripts/check-runner-policy.mjs` (.github#70) | A `pull_request` that adds a job on `ubuntu-*`, `macos-*` or `windows-*`, or switches one to it, unless [`scripts/runner-allowlist.json`](../scripts/runner-allowlist.json) lists it | Hosted jobs that were already there (an image bump included); every hosted job on a push; a runner set by an expression |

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
(with or without Docker, .github#120), `linux/arm64` image builds use
`[self-hosted, linux, arm64, singleton-ci-docker]`, and `lib-publish.yml`
`tag` and `publish` use the dedicated release runner
`[self-hosted, linux, arm64, singleton-release]` (.github#170; Pato, 23 Dec
2026, decision card "Release host"); repo-local workflows may still use
`[self-hosted, linux, arm64, singleton-ci]`.

Why a dedicated runner: round 2 of the review on PR #172 found that on
coolify-1 `singleton-ci` private repos' PR jobs run as the runner's own user,
and that user can write to the runner install (`ReadWritePaths` includes
`/opt/gha-runner-ci`, singleton-sd/infra#69). A PR job could rewrite the
runner and capture the tokens of every later job on it; no workflow change
can stop that. `singleton-home-1` has the same problem plus its Docker guard
escapes (singleton-sd/infra#51). Per singleton-sd/engineering#506,
`singleton-release` runs no PR code and has its own system user, an install
owned by root and read-only to that user, a clean slate after every job
(the only writable folders are wiped), the `singleton-ci` hardening (Docker
and containerd sockets hidden, `NoNewPrivileges=yes`, empty
`CapabilityBoundingSet`) plus `ProtectProc=invisible`, and its own runner
group limited to the private repos that call the shared publish workflows.
This is permanent: credential jobs must not share a runner with PR code.
The other shared credential jobs still run on `singleton-home-1` until
.github#171 moves them. Known gap until engineering#506 reports otherwise:
a runner group admits repositories, and limiting it to the shared workflows
depends on the plan, so a workflow of an allowed repo (including one a pull
request changes) could still ask for `singleton-release` (a runner-policy
check for that is .github#183).
Retire `singleton-release` only if fresh runners per job
(singleton-sd/engineering#467) give the same guarantee.

Defence in depth in `tag` and `publish`: both make `RUNNER_TEMP` (where the
runner writes step outputs) and the workspace 0700 before any credential
exists; `tag` keeps the az session in a 0700 `AZURE_CONFIG_DIR` that an
`always()` step logs out of and removes (only that folder, never `~/.azure`),
and the App token reaches git only through `GIT_CONFIG_*` env vars, never
`.git/config`; `publish` keeps `NODE_AUTH_TOKEN` in the publish step's
environment. None has sudo, and
the Docker engines refuse privileged containers. The `singleton-home-1`
runners have a Docker engine, so the other write-token and
`id-token: write` jobs share a runner pool with Docker jobs that run
caller test code; each runner's job-completed clean-slate hook and idle prune
timer reset it between jobs (singleton-sd/infra#42). A separate Docker-less
label for those jobs is a follow-up if that is not enough. A job that still needs a
GitHub-hosted runner goes in `scripts/runner-allowlist.json` with `repo`,
`workflow`, `job` and a `reason`, in a PR to this repo. `repo: "*"` is
only for jobs that a template copies into every derived repo. Public repos,
and runs whose event has no repository (schedule), are skipped. A `runs-on`
written as an expression only warns. A `runs_on` passed to a shared workflow
counts like `runs-on`; `[self-hosted, …, ubuntu-…]` is not GitHub-hosted.
A job that can run only in a public repo is skipped: its `if:` is an `&&`
chain with `github.event.repository.visibility == 'public'` or
`format('{0}', github.event.repository.private) == 'false'`. Not
`!github.event.repository.private`: that is true on a schedule run, whose event
has no repository, so the job would run hosted in a private repo.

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
