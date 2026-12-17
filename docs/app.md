# App

`app-verify.yml` is the shared verify workflow for NestJS and React/Vite
apps. `app-image.yml` builds and pushes the app's linux/arm64 image
(ADR-025 D6).

## setup-pnpm-node

Composite action that installs pnpm from `package.json#packageManager` and
Node from the version file, `.nvmrc` by default (or the default in
[`docs/versions.md`](versions.md)).
Callers pin `@v1`. There is no `version` input and no other override.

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
| `audit` | `false` | `pnpm audit --prod` |
| `redis` | `false` | Redis service container; sets `REDIS_URL=redis://127.0.0.1:6379` for the test step |
| `image_smoke` | `false` | Local `linux/arm64` build with QEMU and buildx. Does not publish |
| `dockerfile` | `Dockerfile` | Relative to `working_directory` |
| `context` | `.` | Relative to `working_directory` |
| `concurrency_group` | `""` | Extra discriminator when one workflow calls this more than once |

Disabled checks are skipped (`if:`), not silently passed. The job summary
lists ran vs skipped, plus `github.workflow_ref`, `github.sha`, and the
pnpm and Node versions from `setup-pnpm-node`.

### Secrets

| Secret | Required | Notes |
| --- | --- | --- |
| `node_auth_token` | no | Mapped to `NODE_AUTH_TOKEN` on the install step and, with `image_smoke`, to BuildKit secret `NODE_AUTH_TOKEN` on the smoke build (default there: `GITHUB_TOKEN`, not for fork pull requests) |

Callers pass it through the `secrets:` map. `secrets: inherit` is
forbidden.

### Redis

GitHub cannot skip `services:` from an empty `image` expression, and
GitHub Actions does not support YAML merge keys, so this workflow uses
two duplicated jobs gated by `if: inputs.redis` (`verify` and
`verify-redis`). Concurrency is per job (`verify` vs `verify-redis`) and
includes `concurrency_group` so two same-mode callers on the same
directory do not cancel each other. The Redis image is SHA-pinned
(`redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe`,
tag `redis:7.4-alpine`) and health-checked. The spec in
[`tests/fixtures/app-nest`](../tests/fixtures/app-nest/) pings Redis only
when `REDIS_URL` is set.

### Image smoke

When `image_smoke` is true, the job sets up QEMU and buildx, runs
`docker buildx build --platform linux/arm64 --load`, and asserts the
image architecture is `arm64`. No registry login and no push.

The build gets `node_auth_token`, or `GITHUB_TOKEN` (`packages: read`) when
the caller passes none and the run is not a fork pull request (a fork's code
ran in earlier steps and must not see a token), as BuildKit secret `NODE_AUTH_TOKEN` (`--secret id=NODE_AUTH_TOKEN,env=NODE_AUTH_TOKEN`),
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
when the packages need another read token.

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
