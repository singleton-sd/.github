# Proposing a change

Open a pull request against `main` in this repository. Keep it to one concern.
Do not change consumer repositories from here.

## New shared area

A new reusable workflow or composite action belongs in its area under
`docs/<area>.md`. Reserved areas stay stubs until **two callers** exist.
Do not add `deploy` (beyond Pages), `db`, or `infra` workflows
until that bar is met. `app-verify.yml`, `lib-publish.yml`,
`app-image.yml` and `app-image-test.yml` exist. Config reads use
[`actions/app-config-read`](../actions/app-config-read/README.md).

## Contract

Follow [`docs/contract.md`](contract.md):

- Typed, described inputs with defaults, plus `working_directory` when the
  workflow checks out the caller.
- Explicit secrets; never `secrets: inherit`.
- `permissions: {}` at the top; minimal permissions per job.
- SHA-pin third-party actions with a `# vX.Y.Z` comment and refresh
  `.github/workflows/actions.lock` (`node scripts/lint-contract.mjs --write-lock`).
  Pin a `docker://` step by image digest (`docker://image@sha256:<digest>`);
  it is not a lock entry. Pin a job `container:` and each `services:` image
  the same way (`redis@sha256:<digest> # redis:7.4-alpine`), as a literal
  reference: any `${{ }}` expression is refused (.github#414).
- Job summary with workflow ref and SHA.
- A `self-test.yml` caller on the local `./` path; `dry_run` for deploy-type
  workflows.
- Inputs through `env:`, never interpolated into `run:`.
- Concurrency groups that do not use `github.workflow`.

Example callers in docs pin `singleton-sd/.github/...@v1`. Only `self-test.yml`
uses `./.github/workflows/<file>.yml`.

## This repository's own CI

Required check names are `self-ci` and `self-test`. Releases are cut by
`self-release` after those checks are green on `main`. See
[`docs/versioning.md`](versioning.md).

## Org-wide files

Do not add community health files (for example `CODEOWNERS` at the org
`.github` root beyond this repo's own workflows, `SECURITY.md` as an org
default, or `profile/README.md`) without the owner's approval. Files in an
organization `.github` repository can apply org-wide.

Approved so far:

- `.github/PULL_REQUEST_TEMPLATE.md`: the org default PR template, with
  `Closes #`, a verification section and the exact Session Attribution
  block from the `session-attribution-and-rework` skill (ADR-035). Approved
  by Pato on 24 Dec 2026 (.github#193). A repo with its own template keeps
  it (9 repos have their own template without the block: .github#229).
  GitHub fills it in only in the web UI; a PR opened through the API or
  `gh` must copy it. Keep the block identical
  to the skill's; change it there first.
