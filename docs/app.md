# App

`app-verify.yml` is the shared verify workflow for NestJS and React/Vite
apps. `app-image.yml` is not built yet.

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
| `node_auth_token` | no | Mapped to `NODE_AUTH_TOKEN` on the install step and, with `image_smoke`, to BuildKit secret `NODE_AUTH_TOKEN` on the smoke build |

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

When the caller passes `node_auth_token`, the build gets it as BuildKit
secret `NODE_AUTH_TOKEN` (`--secret id=NODE_AUTH_TOKEN,env=NODE_AUTH_TOKEN`),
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
as gzip or plain tar; a zstd layer fails the check because it cannot be read.
Files compressed inside a layer (a `.tgz`, a zip) are not opened, so a token
inside one is not caught; `app-image.yml` opens those. On a leak the image is
also removed from the runner's Docker. Without `node_auth_token` the build and
the job are unchanged. `self-test` `app-verify-secret` builds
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
