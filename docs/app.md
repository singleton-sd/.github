# App

`app-verify.yml` is the shared verify workflow for NestJS and React/Vite
apps. `app-image.yml` builds and pushes the app's linux/arm64 image
(ADR-025 D6). `app-image-test.yml` runs the app's image test script
against that image (.github#528).

`app-template-update.yml` brings the releases of the two app templates to the
repos made from them: [Template updates](template-update.md).

## setup-pnpm-node

Composite action that installs pnpm from `package.json#packageManager` and
Node from the version file, `.nvmrc` by default (or the default in
[`docs/versions.md`](versions.md)).
Callers pin `@v1`. There is no `version` input and no other override.
`Set up pnpm` uses a `TMPDIR` of its own in `RUNNER_TEMP` (#474).

### Inputs

| Input | Default | Notes |
| --- | --- | --- |
| `working_directory` | `.` | Package directory relative to the repository root |
| `cache` | `true` | pnpm store cache via `actions/setup-node`. False also disables setup-node auto-cache. |
| `node_version_file` | `.nvmrc` | Relative to `working_directory`, inside the workspace; any format `actions/setup-node` reads (see the [action README](../actions/setup-pnpm-node/README.md)) |
| `version` | empty | Forbidden. The action fails if this is set |

### Caller example

```yaml
jobs:
  verify:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - name: Check out repository
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - name: Set up pnpm and Node
        uses: singleton-sd/.github/actions/setup-pnpm-node@v1
```

## app-verify.yml

Reusable `workflow_call` for NestJS and React/Vite apps. Callers pin
`singleton-sd/.github/.github/workflows/app-verify.yml@v1`. Local
`./actions/...` paths resolve against the **caller** workspace, so this
workflow checks out `job.workflow_repository` at `job.workflow_sha` into
`.github-workflows-src` and calls `actions/setup-pnpm-node` from that
side path. Right after setup it `rm -rf`s that tree from the caller
workspace so `working_directory: .` lint/format/test (eslint, prettier,
vitest) cannot scan it. A copy is kept in `RUNNER_TEMP` and restored
at the end of the job because GitHub composite post-steps still resolve
the original path.

### Permissions

The job requests `contents: read` and `packages: read` statically. GitHub
validates nested-job permissions at parse time and does not accept
expressions in `permissions:`. Two jobs gated by an input, one with and
one without `packages: read`, would still require every caller to grant
the union (same constraint as `id-token: write` on `pages-build.yml`).
Callers grant both. `packages: read` is unused unless the caller also
passes `secrets.node_auth_token`.

### Inputs

| Input | Default | Notes |
| --- | --- | --- |
| `working_directory` | `.` | App package directory relative to the repository root |
| `typecheck` | `true` | |
| `lint` | `true` | |
| `format_check` | `true` | |
| `build` | `true` | |
| `test` | `true` | |
| `typecheck_script` | `typecheck` | package.json script name (`^[A-Za-z0-9:_-]+$`) |
| `lint_script` | `lint` | |
| `format_script` | `format:check` | |
| `build_script` | `build` | |
| `test_script` | `test` | |
| `test_node_auth_token` | `false` | Opt-in (engineering#150): give the test step `node_auth_token` as `NODE_AUTH_TOKEN`, for a test that builds an image with a private dependency. Off: the test step has no token. Never on a fork's pull request |
| `audit` | `false` | `pnpm audit --prod` |
| `redis` | `false` | Redis service container; sets `REDIS_URL=redis://127.0.0.1:6379` for the test step |
| `postgres` | `false` | Postgres service container; sets `DATABASE_URL=postgres://app_verify_test:app_verify_test@127.0.0.1:5432/app_verify_test` for the test step |
| `redis_server` | `false` | Puts a `redis-server` 8.2 binary on `PATH`, for tests that start and stop their own servers (#457). Separate from `redis`. Needs Docker, so in private repos the job follows `docker_runs_on`. See [Redis and Postgres](#redis-and-postgres) |
| `image_smoke` | `false` | Local `linux/arm64` build with buildx (QEMU only on non-ARM64 runners), in a job of its own, `image-smoke`, beside the verify job. In private repos only that job runs on the arm64 `singleton-ci-docker` runner (.github#120, .github#511). Does not publish. See [Image smoke](#image-smoke) |
| `docker` | `false` | The `verify` job needs a Docker engine (Testcontainers, docker compose, `docker run`). In private repos it then follows `docker_runs_on`: by default the `singleton-home-1` amd64 runners (.github#70, .github#120) |
| `image_smoke_fail_text` | `""` | With `image_smoke`: the image must refuse to start without configuration, and its output must contain this text (#457). Only spaces is an error. See [Image smoke](#image-smoke). An error without `image_smoke` |
| `image_smoke_fail_code` | `1` | The exit code that `image_smoke_fail_text` expects, 1 to 255. Any code other than 1 without that text is an error |
| `dockerfile` | `Dockerfile` | Relative to `working_directory` |
| `context` | `.` | Relative to `working_directory` |
| `concurrency_group` | `""` | Extra discriminator when one workflow calls this more than once |
| `pr_number` | `""` | For the `workflow_dispatch` run that `autofix.yml` starts after its push (#55). When set on `workflow_dispatch`, each job checks that `refs/pull/<n>/head` is the dispatched commit, then checks out `refs/pull/<n>/merge` once its second parent is that commit, and verifies the merge result with the base branch, as a `pull_request` run does ([`scripts/app-verify-merge-ref.sh`](../scripts/app-verify-merge-ref.sh)). Both checks are retried for about 2.5 minutes while GitHub updates the refs (autofix reads the PR before it dispatches, which asks GitHub to recompute the test merge; app-verify's `contents: read` token cannot, and its auth header goes through a temporary git config file, never a command line); if they never hold (a merge conflict, a closed PR, a wrong number), the run fails. Empty, or any other event: the checked-out commit is verified, as before. See [autofix.yml](#autofixyml) |
| `template_version_check` | `""` | For repos made from a template that records a **commit SHA** (#60): the template repo, for example `singleton-sd/react-app-template`. Not for db-template copies: their `.template-version` holds a release tag (`X.Y.Z`, [db.md](db.md)), which this check rejects. When set, each job checks `.template-version` in `working_directory` before the install ([`scripts/template-version-check.sh`](../scripts/template-version-check.sh)): a 40-character lowercase commit SHA passes; the template's `UNSET` marker (first word `UNSET`) passes only when the repository is that template itself; a missing, empty, over-4-KiB or other file fails with an error that names the template README's "Use this template" step. Empty: not checked |
| `docs_only_skip` | `false` | Opt-in (#142). On a `pull_request` run, a `changes` job (`contents: read`, no caller code) checks out the merge commit with depth 2 and lists what the pull request changes against the base branch ([`scripts/docs-only-changes.sh`](../scripts/docs-only-changes.sh)). If every path is docs (any `*.md` except under `.changeset/` or `__snapshots__/`, or a `.md`, `.txt`, image or `.pdf` file under `docs/` at the repository root, so `docs/package.json` or code there is not docs), the verify job, and `image-smoke` with it, is skipped. A skipped job reports success, so a required `verify` check stays green, in well under a minute. Renames count as the old and the new path, so moving code into `docs/` or renaming `x.ts` to `x.md` runs the full job. Deleted files count too. Any other file, an empty diff, any other event (`push`, `workflow_dispatch`), or any failure of the `changes` job runs the full jobs. **Lint and format are skipped too** (they need the install), so Markdown that fails `prettier --check` or markdownlint can merge and then fail the next code PR. Leave it off if a build, test, lint or format check reads Markdown (a docs site, a README imported by the build, `prettier --check .`), or run a Markdown check of your own that needs no install. Output `docs_only`: `true`/`false` when the check ran, otherwise empty |

Disabled checks are skipped (`if:`), not silently passed. The job summary
lists ran vs skipped, plus `github.workflow_ref`, `github.sha`, the
verified merge commit when `pr_number` was used, and the pnpm and Node
versions from `setup-pnpm-node`.

### Secrets

| Secret | Required | Notes |
| --- | --- | --- |
| `node_auth_token` | no | Mapped to `NODE_AUTH_TOKEN` on the install step, on the test step (only with `test_node_auth_token: true`, and no default there) and, with `image_smoke`, to BuildKit secret `NODE_AUTH_TOKEN` on the smoke build (default there: `GITHUB_TOKEN`). Never on a fork's pull request, whatever the caller passes (#61): install fails there if the project needs a private package. With `test_node_auth_token: true` your tests and their dependencies run with it, so pass a token with `packages: read` only |

Callers pass it through the `secrets:` map. `secrets: inherit` is
forbidden.

### Redis and Postgres

GitHub cannot skip `services:` from an empty `image` expression, and
GitHub Actions does not support YAML merge keys, so this workflow uses
one duplicated job per service combination, gated by `if:` on the `redis`
and `postgres` inputs:

| `redis` | `postgres` | Job (check name `<caller job> / <job>`) | Service containers |
| --- | --- | --- | --- |
| `false` | `false` | `verify` | none |
| `true` | `false` | `verify-redis` | Redis |
| `false` | `true` | `verify-postgres` | Postgres |
| `true` | `true` | `verify-postgres-redis` | Postgres and Redis |

Exactly one of these jobs runs, and an unrequested container never starts.
Turning on a second service changes the job name, so update the caller's
required checks with it. `scripts/app-verify-jobs.test.sh` (self-ci) fails
if the copies differ outside `name`, `if`, `concurrency` and `services`.
Concurrency is per job and includes `concurrency_group` so two same-mode
callers on the same directory do not cancel each other.

Both images are SHA-pinned and health-checked; a container that never
becomes healthy fails the job while GitHub initializes containers, before
any step runs.

- Redis: `redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe`
  (tag `redis:7.4-alpine`), `redis-cli ping`.
- Postgres: `postgres@sha256:af0fdbc877fc571fd90e131fc083cd84b6ab35e2123a34192592c016cffb8428`
  (tag `postgres:17.12-alpine`, the production major, see
  `rules/data-stores.md` in the handbook), `pg_isready`. User, password and
  database are all `app_verify_test`: test-only values for a throwaway CI
  container, not a secret. The database is empty; callers run their own
  migrations or schema setup in the test script.

A test can't stop or reconfigure a service container. With
`redis_server: true` the job copies `redis-server` out of
`redis:8.2-bookworm`, pinned by digest in
[`scripts/app-verify-redis-server.sh`](../scripts/app-verify-redis-server.sh),
and puts it on `PATH` before the install, so a test can start its own server.

`REDIS_URL` and `DATABASE_URL` are set on the test step only. With
`postgres: false`, `DATABASE_URL` is unset (not empty); with
`redis: false`, `REDIS_URL` is an empty string, as before. The spec in
[`tests/fixtures/app-nest`](../tests/fixtures/app-nest/) pings Redis and
runs `select 1` through `psql` (on GitHub-hosted Ubuntu runners). Its
`test:<services>` scripts set `EXPECT_SERVICES`, which makes a listed
service required and an unlisted one forbidden (no URL, nothing listening
on its port); plain `test` checks only the URLs that are set.

### Image smoke

When `image_smoke` is true, a separate job, `image-smoke` (check name
`<caller job> / image-smoke`), sets up buildx, and QEMU on a runner that is not
arm64, runs `docker buildx build --platform linux/arm64 --load`, and asserts
the image architecture is `arm64`. No registry login and no push.

The job runs beside the verify job (.github#511). In private repos it is the
only one that waits for the arm64 `singleton-ci-docker` runner; the verify job
runs where it would without `image_smoke`, on the amd64 `singleton-home-1`
runners. So:

- The tests run on amd64, not arm64. Only the image build, and the check below,
  run on arm64.
- With `pr_number`, each job looks up the merge result when it starts, so the
  two can check different ones if the base branch moves in between. Each job
  summary names its own.
- The image is built from a clean checkout, as in `app-image.yml`: nothing that
  the verify job installed or built is in the build context.
- The build runs even if the verify job fails. A failure of either job fails
  the run. If a repo requires checks by name, add `<caller job> / image-smoke`:
  a required verify check alone does not cover the image.

With `image_smoke_fail_text` the job then runs the image as the image's own
`USER`, with no added environment or arguments and no network. It fails unless
the image exits with `image_smoke_fail_code` within 120 seconds and its output
contains the text:

```yaml
      image_smoke: true
      image_smoke_fail_text: MY_SERVICE must be set
```

The build gets `node_auth_token`, or `GITHUB_TOKEN` (`packages: read`) when
the caller passes none. On a fork's pull request it gets no token at all,
whatever the caller passes (#61: the fork's Dockerfile could read it), as BuildKit secret `NODE_AUTH_TOKEN` (`--secret id=NODE_AUTH_TOKEN,env=NODE_AUTH_TOKEN`),
never as a build arg, so a Dockerfile can install private `@singleton-sd`
packages:

```dockerfile
RUN --mount=type=secret,id=NODE_AUTH_TOKEN,required=false \
    NODE_AUTH_TOKEN="$(cat /run/secrets/NODE_AUTH_TOKEN 2>/dev/null || true)" \
    pnpm install --frozen-lockfile
```

The job then saves the image and fails if the token value appears in any
layer file or the image config: the raw value, the value without trailing
whitespace, or its base64 (as in an `.npmrc` `_auth` line). Layers are read
as gzip, zstd (through the `zstd` command, for the containerd image store)
or plain tar; a zstd layer that cannot be decompressed fails the check.
Files compressed inside a layer (a `.tgz`, a zip) are not opened, so a token
inside one is not caught; `app-image.yml` opens those. On a leak the image is
also removed from the runner's Docker. This is the same default as
`app-image.yml`, so one Dockerfile serves both. `self-test` `app-verify-secret` builds
[`Dockerfile.secret`](../tests/fixtures/app-nest/Dockerfile.secret), which
fails unless the secret is mounted.

### Caller example

```yaml
jobs:
  verify:
    uses: singleton-sd/.github/.github/workflows/app-verify.yml@v1
    permissions:
      contents: read
      packages: read
    with:
      working_directory: .
      redis: true
      postgres: true
      audit: true
    secrets:
      node_auth_token: ${{ secrets.NODE_AUTH_TOKEN }}
```

Omit `secrets` when the app does not install private packages.

## app-image.yml

Reusable `workflow_call` that builds one **linux/arm64** image from the
caller's Dockerfile and pushes it to `ghcr.io/<owner>/<image>:<git sha>`
with the OCI label `org.opencontainers.image.revision=<git sha>`. Its
`digest` output feeds `actions/deploy-spool` (#27)
(the host hook deploys by digest, never by tag). Callers pin `@v1`.
Pending Singleton CTO approval under the rule of two (#27; callers
nest-service-template and the services made from it).

| Job | Token | Runs |
| --- | --- | --- |
| `build` | `contents: read`, `packages: read` | Input guard (`scripts/app-image-guard.sh`), QEMU + buildx to an OCI archive (`--provenance=false --sbom=false`, one platform), then `scripts/oci-archive-check.py`: architecture is arm64, the revision label is the SHA, the read token is in no layer, config or history |
| `push` | `GITHUB_TOKEN` `packages: write` | Refuses refs other than `main`, then `skopeo copy --preserve-digests` of that archive to GHCR. No checkout, no build |

No write-capable token exists while the Dockerfile runs.

The secret scan streams every layer file by file and opens gzip, xz, bzip2,
tar and zip files inside it (a `.tgz`, an `npm pack`, a `.tar.xz`), up to 8
levels deep. It searches the token as given and with whitespace stripped, and
its base64 at every byte offset, which catches `_auth=base64(user:token)`. The
build exports with `compression=gzip,force-compression=true`, so base-image
layers published as zstd are recompressed to gzip. The check fails closed on
zstd files, deeper nesting, a zip over 64 MiB, a zip compression method Python
cannot read, and an image that unpacks past 32 GiB. A corrupt file inside a
layer is searched as far as it decodes, with a warning; a corrupt layer fails.

The `build` job outputs the archive's sha256, and `push` refuses an archive
with a different hash: any job in the caller's run can upload an artifact
under the same name.

### Read token (BuildKit secret)

The read token reaches the build only as the BuildKit secret
`NODE_AUTH_TOKEN` (the same id as `app-verify.yml`'s image smoke, so one
Dockerfile serves both). The Dockerfile mounts it for the install step:

```dockerfile
RUN --mount=type=secret,id=NODE_AUTH_TOKEN \
    NODE_AUTH_TOKEN="$(cat /run/secrets/NODE_AUTH_TOKEN)" pnpm install --frozen-lockfile
```

It defaults to `GITHUB_TOKEN` (`packages: read`). Pass `node_auth_token` only
when the packages need another read token. On a fork's pull request the build
gets no token at all, whatever the caller passes (#61).

### Inputs

| Input | Default | Notes |
| --- | --- | --- |
| `working_directory` | `.` | App directory |
| `dockerfile` | `Dockerfile` | Relative to `working_directory`, inside the workspace |
| `context` | `.` | Relative to `working_directory`, inside the workspace |
| `image_name` | caller repo name, lower-cased | One GHCR path segment; set it when one repo builds several images |
| `dry_run` | `false` | Build and check only; nothing is pushed. Allowed on any ref |

Outputs: `image` (`ghcr.io/<owner>/<image>`), `digest` (`sha256:…`, empty on `dry_run`).

### Caller (`publish.yml`)

```yaml
on:
  push:
    branches: [main]

permissions: {}

jobs:
  image:
    uses: singleton-sd/.github/.github/workflows/app-image.yml@v1
    permissions:
      contents: read
      packages: write
```

The deploy job then passes `needs.image.outputs.digest` to
`actions/deploy-spool` on the repo-scoped runner (`rules/deploys.md`).

## app-image-test.yml

Reusable `workflow_call` that runs the caller's image test script against
its built image (.github#528). Callers pin `@v1`. A separate workflow, not a
job in `app-verify.yml`: a called job may not ask for more permissions than
its caller grants, so a `packages: read` job there could break callers that
grant only `contents: read`.

One job, `image-test`. It checks out the caller without persisted
credentials, then runs the script with `IMAGE_TEST_REQUIRED=1` so a skipped
check fails. `NODE_AUTH_TOKEN` is the job's `GITHUB_TOKEN` (`packages:
read`). A fork's pull request is skipped: the job does not run, and no
token reaches the script (#61). `script` and `working_directory` must stay
inside the checkout (`..` and absolute paths fail before the script runs).
The job summary names the workflow ref and SHA.

| Input | Default | Notes |
| --- | --- | --- |
| `script` | `test/image.test.sh` | Relative to `working_directory`, inside the workspace |
| `working_directory` | `.` | App directory |
| `docker_runs_on` | empty | Empty picks `singleton-ci-docker` in a private repo and `ubuntu-latest` in a public one, as in `app-image.yml`. A value replaces it |

Timeout 30 minutes. Callers grant `contents: read` (checkout) and
`packages: read` (the token passed to the script).

### Caller (`ci.yml` / `publish.yml`)

```yaml
jobs:
  image-test:
    uses: singleton-sd/.github/.github/workflows/app-image-test.yml@v1
    permissions:
      contents: read
      packages: read
```

## autofix.yml

Fixes lint and format problems on a pull request and pushes the fix, instead of only failing (#49; Pato, decision card "Auto-fix", 18 Dec 2026). The caller's check-only lint and format jobs (`app-verify.yml`) stay the final gate: problems with no fixer are left for them.

Two jobs, so no write token exists while caller code runs (`rules/ci.md`):

1. `fix` (`contents: read`, `packages: read`): skips fork PRs and a PR whose head is the default branch before any checkout ([`scripts/autofix-plan.mjs`](../scripts/autofix-plan.mjs)), skips a head that is already an autofix commit by `github-actions[bot]` (at most one per head), and skips with a notice when the PR head's `ci_workflow` file is missing or has no `workflow_dispatch` trigger (#54: a branch cut before the caller adopted autofix; merge the base branch into it). The push job checks that again before it pushes. Otherwise it checks out the PR head, checks that its own token is read-only (deleting a branch that does not exist must answer 403, `scripts/token-write-probe.sh`), installs with that token only (the install must leave the checkout clean: gitignore generated output), runs each line of `fix_commands` in `working_directory` (a non-zero exit is reported, not fatal), and uploads the staged change as a patch. Any other event than `pull_request` is skipped without `dry_run`, so autofix can sit in the same `ci.yml` as the checks.
2. `push` (`contents: write`, `actions: write`; skipped on `dry_run` or no change): a fresh checkout of the same head applies the patch, and [`scripts/autofix-patch-check.mjs`](../scripts/autofix-patch-check.mjs) refuses:
   - deletes, renames, mode or type changes, symlinks and binaries;
   - anything under `.github/`, and `.git*` control files;
   - anything outside `working_directory`;
   - more than 500 files or a patch over 2 MiB.

   It then commits `style: autofix lint and format` as `github-actions[bot]` (no hooks) and pushes without force. If the branch moved meanwhile, the push is rejected, nothing is done, and the new head gets its own run. Which token pushes is [below](#autofix-token). A push with `GITHUB_TOKEN` starts no workflow, so without the App key the job then starts `ci_workflow` with `workflow_dispatch` on the PR branch; the checks attach to the new head commit. When the PR head's `ci_workflow` declares a `pr_number` `workflow_dispatch` input, the dispatch sends `inputs[pr_number]` (#55). The run verifies the PR merge result only if `ci.yml` also passes that input to `app-verify.yml` (`with: pr_number`, below). Autofix cannot check that, so the evidence is the "verified merge result" line in app-verify's job summary. Before the dispatch it reads the PR until the API shows the pushed head with a `mergeable` answer (up to about 30 s), which makes GitHub recompute the merge ref for that head. The push job has no `pull-requests` scope, so in a **private** repo that read is refused and app-verify relies on GitHub recomputing the merge ref on its own after the push. Without that input it sends none, with a notice, and the run verifies the branch only.

| Input | Default | Notes |
| --- | --- | --- |
| `working_directory` | `.` | `.` or a plain relative path (`apps/api`); the patch must stay inside it |
| `fix_commands` | `pnpm exec eslint . --fix` and `pnpm exec prettier --write .` | One command per line |
| `ci_workflow` | `ci.yml` | Must have a `workflow_dispatch` trigger on the PR head, or autofix skips (#54); empty skips the dispatch and the check. Set it empty when you pass `autofix_app_private_key`: without a `workflow_dispatch` trigger autofix would skip otherwise |
| `dry_run` | `false` | Diff in the job summary, nothing pushed; allowed on any event |

Outputs: `changed`, `pushed`. Since v1.11.0 (#56) the call job must grant `packages: read` too, or GitHub refuses the call. **Pass no other secret than `autofix_app_private_key`** (#56): a passed `node_auth_token` fails the run, because a caller's `secrets.GITHUB_TOKEN` carries the call job's `contents`/`actions` write scopes into the install. Private `@singleton-sd` packages install with the fix job's own read-only token, so each package's "Manage Actions access" must include the caller repo. The `node_auth_token` input is removed in v2.

<a id="autofix-token"></a>
**Which token pushes (#154).** Pass the key of the `singleton-autofix` App and the push starts one normal `pull_request` run, as a person's push does: nothing is dispatched and no run should be held (UNVERIFIED until the first live push of a caller). Pato chose this in [engineering#476](https://github.com/singleton-sd/engineering/issues/476) (option C) and a separate App for it in [engineering#487](https://github.com/singleton-sd/engineering/issues/487) (option A), both on 23 Dec 2026.

- **What a caller needs:** the App installed on the repo, the variable `AUTOFIX_APP_ID`, the secret `AUTOFIX_APP_PRIVATE_KEY` (a `needs-grok` issue sets all three; nest-service-template has them since [engineering#489](https://github.com/singleton-sd/engineering/issues/489)), and the call below. Its `ci.yml` then needs no `workflow_dispatch` and no `pr_number` input.
- **What the token can do:** `contents: write` on the caller repo only. The `push` job makes it right before the push, after its last step that reads the PR's files; that job installs nothing and runs no caller code. The `fix` job, which does, never gets the key. The token is in no command line, and its action revokes it when the job ends (if the runner is killed first, it expires within 1 hour). The job pushes only to the pull request's own branch, as the event names it, and never to the repository's default branch (the event's, so a re-run uses the one of that time).
- **What it does not protect:** a repository secret can be read by any workflow in a branch of the same repo, so whoever can push a branch there can use the key. That is why it is a separate App with `contents: write` only, and never the `singleton-release` key.
- **When the key is missing:** an unset secret arrives empty, and Dependabot's runs get no Actions secrets. With `ci_workflow: ""` the `push` job then fails before it pushes, because the new head would get no checks. Leave Dependabot's pull requests out, as below.
- **The second run:** the App's push starts the caller's CI again, autofix included. That run stops at the loop guard, because the head is already an autofix commit. With `cancel-in-progress` in the caller, the first run may end as cancelled; the new head has its own full run.
- **What else it starts:** every `pull_request` workflow of the caller, and every `push` workflow whose branch filter matches the pull request's branch, with its secrets and no approval. Give `push` workflows that release or deploy a `branches:` filter.
- **Without the key** autofix works as before: `GITHUB_TOKEN` pushes, then it dispatches `ci_workflow`. That path goes once every caller passes the key.

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened]
permissions: {}
jobs:
  autofix:
    if: ${{ github.event.pull_request.user.login != 'dependabot[bot]' }}
    permissions:
      contents: write
      actions: write
      packages: read
    concurrency:
      group: autofix-${{ github.event.pull_request.number }}
      cancel-in-progress: true
    uses: singleton-sd/.github/.github/workflows/autofix.yml@v1
    with:
      ci_workflow: ""
    secrets:
      autofix_app_private_key: ${{ secrets.AUTOFIX_APP_PRIVATE_KEY }}
```

**Without the App key** (the rest of this section, up to the self-test): set `ci_workflow: ci.yml`, pass no secret, and give the caller's `ci.yml` a `workflow_dispatch:` next to `pull_request:`. On the dispatched run `github.event.pull_request` is empty, so jobs that read it must handle that.

**Verify the merge result after an autofix push (#55).** A `pull_request` run tests `refs/pull/<n>/merge`, but a plain dispatched run tests the branch, so a break that only appears once the base branch is merged in (`main` moved since the branch was cut) would show green on the autofix head. Declare a `pr_number` input on `workflow_dispatch` and pass it to `app-verify.yml`; autofix then sends the PR number, and app-verify verifies the merge commit after matching the PR head to the dispatched commit:

```yaml
on:
  pull_request:
  workflow_dispatch:
    inputs:
      pr_number:
        description: Pull request number (set by autofix.yml; verifies refs/pull/<n>/merge)
        type: string
        required: false
jobs:
  verify:
    permissions:
      contents: read
      packages: read
    uses: singleton-sd/.github/.github/workflows/app-verify.yml@v1
    with:
      pr_number: ${{ inputs.pr_number }}
```

On a `pull_request` run `inputs.pr_number` is empty, so nothing changes there. A caller job with its own `actions/checkout` (not app-verify) still checks out the branch on the dispatched run. If the PR has a merge conflict, the dispatched run fails: merge the base branch into the PR.

**A `pull_request` run waiting for approval after an autofix push is expected (#53). Do not approve it.** On the first live run (nest-service-template PR #41, autofix commit 6942f68) the push also created a `CI` run with event `pull_request`, actor `github-actions[bot]` and conclusion `action_required`, with no jobs (run 50196038323), next to the dispatched `workflow_dispatch` run on the same commit, which passed (run 50196021494). The next autofix push on nest-service-template (PR #59, commit 9f66102, 22 Dec 2026) did the same: a held `pull_request` run with no jobs (51060194337) next to a passing dispatched run (51060174367). While it sits on the head, GitHub shows the PR as `unstable`. The held run stays `action_required` while the PR is open. When the PR is merged, GitHub marks it `failure`, still with no jobs (seen on merges only; a PR closed without merging is UNVERIFIED): run 50196038323 changed at 04:58:19Z on 18 Dec, one second after PR #41 merged, and run 51060194337 at 18:17:43Z on 22 Dec, two seconds after PR #59 merged. That red run on a merged PR is not a failed check of the code, because no job ran. The dispatched run is the real check for that commit. Approving the held run would run the caller's `pull_request` jobs a second time, outside the autofix design. Pato decided [engineering#476](https://github.com/singleton-sd/engineering/issues/476) on 23 Dec 2026: no CI-skip marker; autofix instead pushes with an App token when the caller passes the key ([above](#autofix-token), #154). In a caller that does not, this held run is expected and must not be approved.

No repository setting is known to remove the held run. Pato read nest-service-template's Actions settings on 18 Dec 2026 (nothing changed): "Run workflows from fork pull requests" is off, so the fork-approval options do not apply and are not what holds the run; the default `GITHUB_TOKEN` is read-only and "Allow GitHub Actions to create and approve pull requests" is on. The likely reason (UNVERIFIED) is that GitHub holds a `pull_request` run started by a `GITHUB_TOKEN` push for approval whatever those settings say. A caller workflow change does not help either. `pull_request` trigger filters (`types`, `branches`, `paths`) cannot tell the bot's push from a person's, so filtering out the bot's run would also drop the normal run on every push. A job-level `if:` on `github.actor` cannot skip it: the run is held before any job exists, which is why it shows no jobs (UNVERIFIED beyond the two runs above). A CI-skip marker in the autofix commit message was the other option considered. GitHub's docs say skip instructions "only apply to the push and pull_request events", so the dispatched `workflow_dispatch` run would still check the head (UNVERIFIED on a caller). The engineering baseline says "Never: Use `[skip ci]` or any CI-skip trailer" (`rules/agent-pr-workflow.md`, `templates/00-baseline.mdc`). That rule is written for agents' own commits, and whether it covers a commit a workflow makes is not decided; the shared `release-version.yml` already pushes `chore(release): vX.Y.Z [skip ci]` commits to callers' default branches. A marker could also reach `main` and skip every `push` run for that commit there, through a rebase merge (the autofix commit lands unchanged, often as the head) or a squash merge (depending on the repo's squash commit message setting, the squashed message can list every commit message): main CI and publish gates would not run for that commit, and its release by `release-version.yml` would wait until the next merge to `main` that runs (the release covers every commit since the last tag). Pato rejected it in [engineering#476](https://github.com/singleton-sd/engineering/issues/476) on 23 Dec 2026, so autofix does not use one. Do not loosen fork or approval settings to make it go away. Pushing with an App token instead of `GITHUB_TOKEN` is not a drop-in fix: that push would start a real `pull_request` run and re-trigger autofix on `synchronize`, so it is a separate design change that also has to stop the `workflow_dispatch` and handle autofix re-entry, and a security decision on token scope (`rules/ci.md`). That is the redesign Pato chose, described [above](#autofix-token).

`self-test.yml` runs [`tests/fixtures/autofix-app/`](../tests/fixtures/autofix-app/) with `dry_run`: a dirty run, where `scripts/fix.mjs` fixes seeded double quotes and one command exits non-zero, must report `changed`; a clean run must not. A live push is first proven by the template adoption (nest-service-template#38).
