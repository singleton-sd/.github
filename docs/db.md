# Db

The `db` area holds `db-migrate.yml` (#28). Pato opened it as CTO on
18 Dec 2026 (engineering ADR-011 amendment, ADR-025 Amendment 7). Callers:
`leasemate-db`, `tenancy-db`, and `db-template` as the fixture.

## db-migrate.yml

Migrations live in the product's `<p>-db` repo and run as a deploy step
before the app deploys, never at app start (ADR-025 Amendment 3). The runner
never holds a database credential (`rules/deploys.md`):

1. The caller's `app-image.yml@v1` job builds the migrate image (linux/arm64)
   and pushes it by digest.
2. `db-migrate.yml@v1` runs on the `<p>-db` repo's own repo-scoped runner and
   sends one schema-2 request with `kind: db-migrate` through
   [`actions/deploy-spool`](../actions/deploy-spool/README.md).
3. The root hook checks the request, pulls the image by digest and runs it
   once with the `<p>_migrator` role from Key Vault. Only `migrated` passes;
   `failed` or `refused` fails the job.

Live runs wait for the hook's `db-migrate` kind (engineering#63). Until then,
use `dry_run: true`.

`app-image.yml` builds on any ref but only pushes from `main`. A live
`db-migrate` run refuses anything but a `push` to `main` before it writes a
request, so a branch run builds and checks the image and stops there. Guard
the caller's jobs with `if: github.ref == 'refs/heads/main'` to skip the
build too.

### Caller (`<p>-db/.github/workflows/deploy.yml`)

```yaml
name: deploy
on:
  push:
    branches: [main]
permissions: {}
concurrency:
  group: db-migrate
  cancel-in-progress: false
jobs:
  image:
    permissions:
      contents: read
      packages: write
    uses: singleton-sd/.github/.github/workflows/app-image.yml@v1
    with:
      dockerfile: Dockerfile.migrate # TODO: the db-template#6 file name
  migrate:
    needs: image
    permissions:
      contents: read
    uses: singleton-sd/.github/.github/workflows/db-migrate.yml@v1
    with:
      runs_on: '["self-hosted", "leasemate-db"]' # TODO: the runner label Server registers
      digest: ${{ needs.image.outputs.digest }}
```

Never `cancel-in-progress: true`: a cancelled run withdraws its request only
while the hook hasn't claimed it.

### Inputs

| Input | Default | Notes |
| --- | --- | --- |
| `runs_on` | required | JSON list of runner labels. Live runs need the repo's own runner (`gha-runner-<p>-db`, one per `<p>-db` repo, rules/deploys.md) |
| `digest` | `""` | Migrate image digest from `app-image.yml`. Required unless `dry_run`; on a dry run, empty becomes an all-zero placeholder |
| `app` | repo name | Spool `/opt/gha-runner-<app>/deploy-spool`; `[a-z0-9-]` |
| `timeout_seconds` | `900` | How long to wait for `migrated` or a failure state; 1 to 1500 (the job stops at 30 minutes) |
| `dry_run` | `false` | Write the request to the runner temp dir only; any ref |

Outputs: `state` (`migrated`, `dry_run` or the failure state) and `request`
(the request JSON, dry run only).

TODO (engineering#63): the job summary will list the migrations applied, or
the failed file, once the hook's status format for `db-migrate` is fixed.
