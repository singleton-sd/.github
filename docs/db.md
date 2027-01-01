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
| `timeout_seconds` | `1500` | How long to wait for `migrated` or a failure state, 1 to 1500. The default is longer than the hook's own steps can take together; if the hook is stopped at its service limit (also 1500), the run can still report a timeout. The job stops at 30 minutes |
| `dry_run` | `false` | Write the request to the runner temp dir only; any ref |

Outputs: `state` (`migrated`, `dry_run` or the failure state) and `request`
(the request JSON, dry run only).

TODO (engineering#63): the job summary will list the migrations applied, or
the failed file, once the hook's status format for `db-migrate` is fixed.

## db-template-sync.yml

Template sync for `<p>-db` copies of `singleton-sd/db-template` (D-DT-9,
engineering#162). It is the only place the third-party
`AndreasAugustin/actions-template-sync` runs, under the rules/ci.md
"Template sync" exception (amended in engineering#167).

- **check** (no token): skips with a step summary in db-template itself and
  while either App ID or private key is missing. A `dry_run` call also stops
  here. Writes the workflow ref and SHA.
- **sync** (`contents: read`, no `id-token`) runs only these steps:
  1. Check out the copy.
  2. Mint the source token: read App, `contents: read` on db-template only.
  3. Compare `.template-version` with the newest db-template `vX.Y.Z` tag.
  4. Mint the target token: write App, `contents`, `pull-requests` and
     `workflows` write on this copy only.
  5. Run the action, as the last step. It uses `-X theirs` and keeps the
     files listed in `.github/.templatesyncignore`.

  Each private key goes only to its own mint step. No install, no hooks,
  no tags.

The two App private keys live in Key Vault (the source of truth) and are
copied to repo-level secrets on each copy, as with `RELEASE_APP_PRIVATE_KEY`
(Pato, 19 Dec 2026, 8:22 AM AEDT, engineering#162). The App IDs, secret
names and Key Vault secret names are TODO until engineering#157 records them.

### Caller (`<p>-db/.github/workflows/template-sync.yml`)

```yaml
name: Template sync
on:
  workflow_dispatch:
permissions: {}
jobs:
  sync:
    permissions:
      contents: read
    uses: singleton-sd/.github/.github/workflows/db-template-sync.yml@v1
    with:
      source_app_id: ${{ vars.TODO_READ_APP_ID }}    # engineering#157
      target_app_id: ${{ vars.TODO_WRITE_APP_ID }}   # engineering#157
    secrets:
      source_app_private_key: ${{ secrets.TODO_READ_APP_PRIVATE_KEY }}
      target_app_private_key: ${{ secrets.TODO_WRITE_APP_PRIVATE_KEY }}
```

Never `secrets: inherit`. Before the first sync, the copy needs:
- a `template_sync` label (the target token has no `issues: write`);
- a `.template-version` file (`X.Y.Z`; `0.0.0` for a copy made before the
  first template tag);
- the write App installed on the copy.

### Inputs

| Input | Type | Default | Notes |
| --- | --- | --- | --- |
| `source_app_id` | string | `""` | Read App ID. Empty skips. |
| `target_app_id` | string | `""` | Write App ID. Empty skips. |
| `dry_run` | boolean | `false` | Check only: no token, no action. |
| `runs_on` | string | `""` | Runner labels as JSON, for both jobs. A private caller on a schedule must pass it, because that event has no repository. |
| `sync_runs_on` | string | `""` | The same for the `sync` job alone, which holds the write token: pass `'["singleton-token"]'` (.github#484). Empty follows `runs_on`; if that is empty too, a private repo gets `singleton-token`, and a schedule `ubuntu-latest`. |

Secrets (both optional; a missing one skips): `source_app_private_key`,
`target_app_private_key`. Outputs: `state` (`sync`, `dry_run` or
`skipped`) and `behind` (`true` when the action ran).

`self-test.yml` covers the skip path (no credentials) and the dry-run path
(placeholder IDs and non-key strings; it stops in the check job).
`scripts/db-template-sync-check.test.sh` covers the db-template self-skip,
missing credentials and bad App IDs. A live run waits for the two Apps
(engineering#157) and the direct-push audit (db-template#51).

